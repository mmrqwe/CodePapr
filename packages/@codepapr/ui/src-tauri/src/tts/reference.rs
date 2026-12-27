use codepapr_core::{
    download_verification::{compute_file_hash, verify_sha256},
    shell::process_tree::background_command,
};
use std::{
    fs,
    io::{self, Cursor, Read},
    path::{Path, PathBuf},
    process::Stdio,
};

use base64::Engine;
use rodio::{Decoder, Source};

use super::{sanitize_character_id, validate_voice_path_in};

// Match the desktop TTS response and training-sample limits.
const MAX_REFERENCE_BYTES: usize = 50 * 1024 * 1024;
const TOO_LARGE: &str = "Reference audio exceeds 50 MiB";

fn decode_audio(encoded: &str, limit: usize) -> Result<Vec<u8>, String> {
    if encoded.len() > limit.div_ceil(3) * 4 {
        return Err(TOO_LARGE.into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|error| format!("Invalid audio data: {error}"))?;
    // Up to two extra bytes can fit in the final padded base64 group.
    if bytes.len() > limit {
        return Err(TOO_LARGE.into());
    }
    Ok(bytes)
}

/// An uploaded WAV must be complete. The playback parser accepts partial
/// streams and only handles 16-bit PCM. Walk the RIFF boundaries here and
/// delegate format, sample count and channel checks to hound.
fn reference_wav_spec(bytes: &[u8]) -> Option<hound::WavSpec> {
    let mut remaining = bytes;
    if hound::read_wave_header(&mut remaining).ok()? != bytes.len() as u64 {
        return None;
    }
    let mut format = None;
    let mut audio = None;
    while !remaining.is_empty() {
        let size = u32::from_le_bytes(remaining.get(4..8)?.try_into().ok()?) as usize;
        let (chunk, rest) = remaining.split_at_checked(8usize.checked_add(size)?)?;
        match &chunk[..4] {
            b"fmt " if format.is_none() => format = Some(chunk),
            b"data" if format.is_some() && audio.is_none() => audio = Some(chunk),
            b"fmt " | b"data" => return None,
            _ => {}
        }
        if rest.is_empty() {
            break;
        }
        // Odd RIFF chunks have a pad byte before the next chunk header.
        remaining = rest.get(size & 1..)?;
    }

    // Pass the original slices without extra copies or metadata chunks.
    let format = format?;
    let wav = hound::WavReader::new((&bytes[..12]).chain(format).chain(audio?)).ok()?;
    let spec = wav.spec();
    let frame_size = u16::from_le_bytes(format.get(20..22)?.try_into().ok()?);
    let width = spec.bits_per_sample;
    let packed = spec.channels.checked_mul(width / 8)?;
    let padded_24 = width == 24 && spec.channels.checked_mul(4) == Some(frame_size);
    (spec.sample_rate > 0
        && wav.duration() > 0
        && matches!(width, 8 | 16 | 24 | 32)
        && (frame_size == packed || padded_24))
        .then_some(spec)
}

pub(super) fn save_voice_file(
    dir: &Path,
    character_id: &str,
    base64_data: &str,
    extension: &str,
) -> Result<String, String> {
    sanitize_character_id(character_id)?;
    let extension = extension.to_ascii_lowercase();
    if extension.is_empty()
        || extension.len() > 16
        || !extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        return Err("Invalid file extension".to_string());
    }

    let encoded = base64_data
        .split_once(";base64,")
        .map_or(base64_data, |(_, data)| data);
    let data = decode_audio(encoded, MAX_REFERENCE_BYTES)?;
    if extension == "wav" && reference_wav_spec(&data).is_none() {
        return Err("Invalid or incomplete reference WAV".into());
    }
    fs::create_dir_all(dir).map_err(|error| format!("Cannot create voices directory: {error}"))?;
    let staging = tempfile::tempdir_in(dir)
        .map_err(|error| format!("Cannot prepare reference audio: {error}"))?;
    let staged_wav = staging.path().join("reference.wav");
    match extension.as_str() {
        "wav" => fs::write(&staged_wav, &data)
            .map_err(|error| format!("Cannot write reference audio: {error}"))?,
        "mp3" => convert_mp3_to_wav(data, &staged_wav)?,
        _ => {
            let input = staging.path().join(format!("input.{extension}"));
            fs::write(&input, &data)
                .map_err(|error| format!("Cannot write reference audio: {error}"))?;
            convert_with_ffmpeg(&input, &staged_wav)?;
        }
    }

    let size = fs::metadata(&staged_wav)
        .map_err(|err| err.to_string())?
        .len();
    if size > MAX_REFERENCE_BYTES as u64 {
        return Err(TOO_LARGE.into());
    }
    // A role may still reference a previous clip while an edit is open or abandoned.
    fs::OpenOptions::new()
        .write(true)
        .open(&staged_wav)
        .and_then(|file| file.sync_all())
        .map_err(|error| format!("Cannot sync reference audio: {error}"))?;
    let digest = compute_file_hash(&staged_wav, false)?;
    let destination = dir.join(format!("{character_id}_ref.{digest}.wav"));
    let staged_path = tempfile::TempPath::try_from_path(staged_wav)
        .map_err(|error| format!("Cannot prepare reference audio: {error}"))?;
    if let Err(error) = staged_path.persist_noclobber(&destination) {
        if error.error.kind() != io::ErrorKind::AlreadyExists
            || !fs::symlink_metadata(&destination).is_ok_and(|metadata| metadata.is_file())
        {
            return Err(format!("Cannot save reference audio: {}", error.error));
        }
        verify_sha256(&destination, &digest)?;
    }
    #[cfg(unix)]
    fs::File::open(dir)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| format!("Cannot sync voices directory: {error}"))?;

    let path = validate_voice_path_in(&destination.to_string_lossy(), dir, true)?;
    Ok(path.to_string_lossy().into_owned())
}

fn convert_mp3_to_wav(data: Vec<u8>, output: &Path) -> Result<(), String> {
    let mut decoder = Decoder::new_mp3(Cursor::new(data))
        .map_err(|error| format!("Cannot decode MP3: {error}"))?;
    let channels = usize::from(decoder.channels());
    let sample_rate = decoder.sample_rate();
    if channels == 0 || sample_rate == 0 {
        return Err("MP3 has an invalid audio format".to_string());
    }
    let mut samples = std::iter::from_fn(|| {
        let first = i32::from(decoder.next()?);
        let rest = decoder
            .by_ref()
            .take(channels - 1)
            .map(i32::from)
            .sum::<i32>();
        Some(((first + rest) / channels as i32) as i16)
    })
    .peekable();
    if samples.peek().is_none() {
        return Err("MP3 contains no audio samples".to_string());
    }

    let write_wav = || -> Result<(), hound::Error> {
        let mut writer = hound::WavWriter::create(
            output,
            hound::WavSpec {
                channels: 1,
                sample_rate,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )?;
        for (index, sample) in samples.enumerate() {
            if index >= (MAX_REFERENCE_BYTES - 44) / 2 {
                return Err(hound::Error::FormatError(TOO_LARGE));
            }
            writer.write_sample(sample)?;
        }
        writer.finalize()
    };
    write_wav().map_err(|error| format!("Cannot write reference WAV: {error}"))
}

fn convert_with_ffmpeg(input: &Path, output: &Path) -> Result<(), String> {
    let ffmpeg = find_ffmpeg().ok_or("FFmpeg is required to convert this audio format")?;
    let result = background_command(ffmpeg)
        .args(["-nostdin", "-loglevel", "error", "-i"])
        .arg(input)
        .args(["-ar", "16000", "-ac", "1", "-sample_fmt", "s16"])
        .arg("-fs")
        .arg((MAX_REFERENCE_BYTES + 1).to_string())
        .arg(output)
        .output()
        .map_err(|error| format!("Cannot run FFmpeg: {error}"))?;
    if !result.status.success() {
        return Err(format!(
            "Cannot convert audio to WAV: {}",
            String::from_utf8_lossy(&result.stderr).trim()
        ));
    }
    Ok(())
}

fn find_ffmpeg() -> Option<PathBuf> {
    let mut candidates = vec![PathBuf::from("ffmpeg")];
    #[cfg(windows)]
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let local_app_data = PathBuf::from(local_app_data);
        candidates.push(local_app_data.join("Microsoft/WinGet/Links/ffmpeg.exe"));
        candidates.push(local_app_data.join("codepapr/bin/ffmpeg.exe"));
    }
    #[cfg(not(windows))]
    candidates.extend([
        PathBuf::from("/opt/homebrew/bin/ffmpeg"),
        PathBuf::from("/usr/local/bin/ffmpeg"),
    ]);

    candidates.into_iter().find(|candidate| {
        background_command(candidate)
            .arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn generated_wav(amplitude: i16) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 16_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut wav = hound::WavWriter::new(&mut bytes, spec).unwrap();
        for _ in 0..128 {
            wav.write_sample(amplitude).unwrap();
            wav.write_sample(-amplitude).unwrap();
        }
        wav.finalize().unwrap();
        bytes.into_inner()
    }

    #[test]
    fn checks_both_encoded_and_unpadded_audio_size() {
        assert_eq!(decode_audio("YWI=", 2).unwrap(), b"ab");
        assert_eq!(decode_audio("YWJj", 2).unwrap_err(), TOO_LARGE);
        assert_eq!(decode_audio("YWJjZGU=", 2).unwrap_err(), TOO_LARGE);
    }

    #[test]
    fn imports_integer_and_float_samples_with_padded_metadata() {
        use hound::SampleFormat::{Float, Int};

        let dir = tempfile::tempdir().unwrap();
        for (bits, format) in [(8, Int), (16, Int), (24, Int), (32, Int), (32, Float)] {
            let mut bytes = Cursor::new(Vec::new());
            let spec = hound::WavSpec {
                channels: 2,
                sample_rate: 48_000,
                bits_per_sample: bits,
                sample_format: format,
            };
            let mut writer = hound::WavWriter::new(&mut bytes, spec).unwrap();
            for _ in 0..8 {
                match format {
                    Int => writer.write_sample(0i32).unwrap(),
                    Float => writer.write_sample(0f32).unwrap(),
                }
            }
            writer.finalize().unwrap();
            let mut wav = bytes.into_inner();
            wav.splice(12..12, *b"JUNK\x03\0\0\0tag\0");
            wav.extend_from_slice(b"LIST\x04\0\0\0INFO");
            let size = (wav.len() - 8) as u32;
            wav[4..8].copy_from_slice(&size.to_le_bytes());
            let encoded = base64::engine::general_purpose::STANDARD.encode(&wav);
            let saved = save_voice_file(dir.path(), "char_test", &encoded, "WAV").unwrap();
            assert_eq!(fs::read(saved).unwrap(), wav);
        }
    }

    #[test]
    fn invalid_reference_never_publishes_or_replaces_existing_audio() {
        let dir = tempfile::tempdir().unwrap();
        let valid = generated_wav(500);
        let base64 = base64::engine::general_purpose::STANDARD;
        let saved =
            save_voice_file(dir.path(), "char_test", &base64.encode(&valid), "wav").unwrap();
        let mut invalid = vec![b"not wave data".to_vec(), valid[..valid.len() - 2].to_vec()];
        for (offset, value) in [(4, 0), (24, 0), (40, u32::MAX), (40, 0), (40, 1)] {
            let mut bytes = valid.clone();
            bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
            invalid.push(bytes);
        }
        let mut partial_frame = valid.clone();
        partial_frame.pop();
        let size = partial_frame.len() as u32;
        partial_frame[4..8].copy_from_slice(&(size - 8).to_le_bytes());
        partial_frame[40..44].copy_from_slice(&(size - 44).to_le_bytes());
        invalid.push(partial_frame);
        for bytes in invalid {
            assert!(
                save_voice_file(dir.path(), "char_test", &base64.encode(bytes), "wav").is_err()
            );
        }
        assert_eq!(fs::read(saved).unwrap(), valid);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn new_upload_preserves_legacy_and_previous_sample_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_path = dir.path().join("char_test_ref.wav");
        let legacy_wav = generated_wav(125);
        fs::write(&legacy_path, &legacy_wav).unwrap();
        let saved_wav = generated_wav(250);
        let draft_wav = generated_wav(500);
        let base64 = base64::engine::general_purpose::STANDARD;

        let saved =
            save_voice_file(dir.path(), "char_test", &base64.encode(&saved_wav), "wav").unwrap();
        let draft =
            save_voice_file(dir.path(), "char_test", &base64.encode(&draft_wav), "wav").unwrap();

        assert_ne!(saved, draft);
        assert!(validate_voice_path_in(&legacy_path.to_string_lossy(), dir.path(), true).is_ok());
        assert_eq!(fs::read(legacy_path).unwrap(), legacy_wav);
        assert_eq!(fs::read(saved).unwrap(), saved_wav);
        assert_eq!(fs::read(&draft).unwrap(), draft_wav);
        assert_eq!(
            save_voice_file(dir.path(), "char_test", &base64.encode(&draft_wav), "wav").unwrap(),
            draft
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    }

    #[test]
    fn upload_refuses_to_replace_mismatched_content_at_destination() {
        use sha2::{Digest, Sha256};

        let dir = tempfile::tempdir().unwrap();
        let incoming = generated_wav(250);
        let existing = generated_wav(500);
        let digest = Sha256::digest(&incoming);
        let path = dir.path().join(format!("char_test_ref.{digest:x}.wav"));
        fs::write(&path, &existing).unwrap();
        let data = base64::engine::general_purpose::STANDARD.encode(incoming);

        assert!(save_voice_file(dir.path(), "char_test", &data, "wav").is_err());
        assert_eq!(fs::read(path).unwrap(), existing);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn imports_mp3_as_mono_wav_and_preserves_it_on_failed_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let mp3 = include_bytes!("fixtures/stereo-tone.mp3");
        let data_url = format!(
            "data:audio/mpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(mp3)
        );
        let path = save_voice_file(dir.path(), "char_test", &data_url, "MP3").unwrap();
        let digest = compute_file_hash(Path::new(&path), false).unwrap();
        assert_eq!(
            Path::new(&path).file_name().unwrap().to_str().unwrap(),
            format!("char_test_ref.{digest}.wav")
        );

        let mut reader = hound::WavReader::open(&path).unwrap();
        assert_eq!(reader.spec().channels, 1);
        assert_eq!(reader.spec().sample_rate, 32_000);
        assert_eq!(reader.spec().bits_per_sample, 16);
        assert!(reader.duration() > reader.spec().sample_rate / 10);
        assert!(reader.samples::<i16>().any(|sample| sample.unwrap() != 0));
        drop(reader);

        let valid_wav = fs::read(&path).unwrap();
        assert!(save_voice_file(dir.path(), "char_test", "YmFkIG1wMw==", "mp3").is_err());
        assert_eq!(fs::read(&path).unwrap(), valid_wav);
        let replacement = save_voice_file(dir.path(), "char_test", &data_url, "mp3").unwrap();
        assert_eq!(replacement, path);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
