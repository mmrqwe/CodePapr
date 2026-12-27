use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

// codepapr_finetune.py rejects smaller manifests.
pub(super) const MIN_SAMPLES: usize = 5;
const MAX_WAV_BYTES: u64 = 50 * 1024 * 1024;
const GENERATED_PREFIX: &str = "codepapr-sample-";

fn manifest_names(text: &str) -> impl Iterator<Item = &str> {
    text.lines().filter_map(|line| {
        let mut fields = line.splitn(4, '|');
        let name = fields.next()?;
        let single_file = Path::new(name).file_name()?.to_str()? == name;
        (single_file && fields.nth(2).is_some_and(|s| !s.trim().is_empty())).then_some(name)
    })
}

pub(super) fn cached_count(train: &Path) -> Option<usize> {
    let text = fs::read_to_string(train.join("metadata.list")).ok()?;
    let count = manifest_names(&text)
        .filter(|name| {
            fs::symlink_metadata(train.join(name))
                .is_ok_and(|meta| meta.is_file() && meta.len() > 44)
        })
        .count();
    (count >= MIN_SAMPLES).then_some(count)
}

/// New samples have distinct names. Publishing metadata is the only commit
/// point, so an interrupted regeneration cannot mix new audio with old text.
#[derive(Default)]
pub(super) struct Samples {
    files: Vec<PathBuf>,
    rows: Vec<String>,
}

impl Drop for Samples {
    fn drop(&mut self) {
        for path in &self.files {
            let _ = fs::remove_file(path);
        }
    }
}

impl Samples {
    pub fn add(
        &mut self,
        train: &Path,
        response: impl Read,
        language: &str,
        sentence: &str,
    ) -> Result<(), String> {
        let mut bytes = Vec::new();
        response
            .take(MAX_WAV_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_WAV_BYTES
            || !super::parse_wav_header(&bytes).is_some_and(|wav| {
                let frame = usize::from(wav.channels) * 2;
                let len = bytes.len() - wav.data_offset;
                len >= frame && len % frame == 0
            })
        {
            return Err("合成返回的 WAV 音频无效".into());
        }

        let mut file = tempfile::Builder::new()
            .prefix(GENERATED_PREFIX)
            .rand_bytes(12)
            .suffix(".wav")
            .tempfile_in(train)
            .map_err(|e| e.to_string())?;
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        let (_, path) = file.keep().map_err(|e| e.to_string())?;
        let name = path.file_name().unwrap().to_string_lossy();
        let text: String = sentence
            .chars()
            .filter(|c| !c.is_control())
            .map(|ch| if ch == '|' { '｜' } else { ch })
            .collect();
        self.rows.push(format!("{name}|default|{language}|{text}"));
        self.files.push(path);
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    pub fn publish(mut self, train: &Path) -> Result<(), String> {
        if self.len() < MIN_SAMPLES {
            return Err(format!(
                "微调至少需要 {MIN_SAMPLES} 条有效音频，当前只有 {} 条",
                self.len()
            ));
        }
        let manifest = train.join("metadata.list");
        let old = fs::read_to_string(&manifest).unwrap_or_default();
        let mut next = tempfile::NamedTempFile::new_in(train).map_err(|e| e.to_string())?;
        next.write_all(self.rows.join("\n").as_bytes())
            .and_then(|_| next.as_file().sync_all())
            .map_err(|e| e.to_string())?;
        next.persist(&manifest).map_err(|e| e.to_string())?;
        self.files.clear();

        // Clean only our own previous generated names. Never remove imported
        // clips or any other files a user may have added to the train folder.
        for name in manifest_names(&old) {
            if name
                .strip_prefix(GENERATED_PREFIX)
                .and_then(|s| s.strip_suffix(".wav"))
                .is_some_and(|id| id.len() == 12 && id.bytes().all(|b| b.is_ascii_alphanumeric()))
            {
                let _ = fs::remove_file(train.join(name));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip() -> Vec<u8> {
        let mut wav = super::super::tests::make_wav_header(24000, 1);
        wav[4..8].copy_from_slice(&38u32.to_le_bytes());
        wav[40..44].copy_from_slice(&2u32.to_le_bytes());
        wav.extend_from_slice(&[0, 0]);
        wav
    }

    fn batch(dir: &Path, count: usize) -> Samples {
        let mut samples = Samples::default();
        for _ in 0..count {
            samples
                .add(dir, clip().as_slice(), "zh", "test|text")
                .unwrap();
        }
        samples
    }

    #[test]
    fn failed_regeneration_keeps_the_original_dataset_and_reclaims_temporary_audio() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let meta = dir.join("metadata.list");
        fs::write(dir.join("imported.wav"), clip()).unwrap();
        batch(dir, 5).publish(dir).unwrap();
        let original = fs::read_to_string(&meta).unwrap();
        assert!(original.contains("test｜text"));
        let mut partial = batch(dir, 4);
        assert!(partial
            .add(dir, [0u8; 120].as_slice(), "zh", "invalid")
            .is_err());
        assert!(partial.publish(dir).is_err());
        assert_eq!(fs::read_to_string(&meta).unwrap(), original);
        assert_eq!(cached_count(dir), Some(5));
        batch(dir, 5).publish(dir).unwrap();
        assert_eq!(fs::read_dir(dir).unwrap().count(), 7);
        assert!(dir.join("imported.wav").exists());
    }

    #[test]
    fn manifest_write_failure_does_not_leave_orphaned_samples() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        fs::create_dir(dir.join("metadata.list")).unwrap();
        assert!(batch(dir, 5).publish(dir).is_err());
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }

    #[test]
    fn missing_samples_or_short_manifests_are_not_trainable() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let meta = dir.join("metadata.list");
        fs::write(&meta, "").unwrap();
        assert_eq!(cached_count(dir), None);
        let mut lines = Vec::new();
        for i in 0..5 {
            let file = format!("{i:03}.wav");
            lines.push(format!("{file}|default|zh|sample"));
            fs::write(&meta, lines.join("\n")).unwrap();
            assert_eq!(cached_count(dir), None);
            fs::write(dir.join(&file), clip()).unwrap();
        }
        assert_eq!(cached_count(dir), Some(5));
        fs::remove_file(dir.join("002.wav")).unwrap();
        assert_eq!(cached_count(dir), None);
    }
}
