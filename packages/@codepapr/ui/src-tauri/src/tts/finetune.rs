use crate::tts::installer::{self, VENV_DIR_NAME};
use crate::tts::{default_gpt_sovits_path, voices_dir};
use codepapr_core::shell::process_tree::background_command;
use std::{
    fs,
    path::{Path, PathBuf},
    thread,
};
use tauri::{AppHandle, Emitter};

pub(super) static TRAINING: super::job::Slot = super::job::Slot::new();

pub(crate) fn cancel() {
    TRAINING.cancel();
}

#[derive(Clone, serde::Serialize)]
pub(crate) struct FinetuneProgress {
    pub character_id: String,
    pub step: String,
    pub percent: u8,
    pub log_line: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
}

impl FinetuneProgress {
    fn new(character_id: &str, step: &str, percent: u8, log_line: &str) -> Self {
        Self {
            character_id: character_id.to_string(),
            step: step.to_string(),
            percent,
            log_line: log_line.to_string(),
            device: None,
        }
    }
}

#[derive(Clone, serde::Serialize)]
pub(crate) struct FinetuneDone {
    pub character_id: String,
    pub model_path: String,
}

#[derive(Clone, serde::Serialize)]
pub(crate) struct FinetuneError {
    pub character_id: String,
    pub error: String,
}

fn emit_progress(app: &AppHandle, cid: &str, step: &str, percent: u8, log: &str) {
    let _ = app.emit(
        "tts-finetune-progress",
        FinetuneProgress::new(cid, step, percent, log),
    );
}

pub(crate) fn start_finetune(
    app: AppHandle,
    character_id: String,
    train_audio_dir: PathBuf,
) -> Result<(), String> {
    let job = TRAINING.begin("fine-tuning")?;
    let gpt_sovits_path = default_gpt_sovits_path();
    let venv_path = gpt_sovits_path.join(VENV_DIR_NAME);
    let venv_python = installer::venv_python_path(&venv_path);

    if !venv_python.exists() {
        return Err("GPT-SoVITS not installed. Please install TTS first.".to_string());
    }

    let output_dir = super::character_directory(&character_id)?;
    let train_dir = resolve_training_dir(&output_dir, &train_audio_dir)?;
    // Python writes multiple intermediate files and copies the final model
    // non-atomically. Keep all of that away from the previous usable model.
    let staging = tempfile::tempdir_in(&output_dir)
        .map_err(|err| format!("Cannot prepare training output: {err}"))?;

    installer::deploy_finetune_script(&gpt_sovits_path)?;
    let finetune_script = gpt_sovits_path.join("codepapr_finetune.py");

    let cid = character_id;
    let app_clone = app;

    thread::Builder::new()
        .spawn(move || {
            if job.process.check_active().is_err() {
                return;
            }
            let mut cmd = background_command(&venv_python);
            cmd.arg("-u")
                .arg(&finetune_script)
                .arg("--train_dir")
                .arg(&train_dir)
                .arg("--output_dir")
                .arg(staging.path())
                .arg("--epochs")
                .arg("30")
                .arg("--batch_size")
                .arg("1")
                .current_dir(&gpt_sovits_path);
            #[cfg(any(windows, target_os = "macos"))]
            {
                let device = super::server::recommended_device(&gpt_sovits_path);
                #[cfg(windows)]
                if device == "cuda" {
                    super::cuda::configure_python(&mut cmd, &venv_path);
                }
                cmd.arg("--device").arg(device);
            }
            cmd.env("PYTHONIOENCODING", "utf-8");
            cmd.env("PYTHONUNBUFFERED", "1");
            cmd.env("PYTORCH_ENABLE_MPS_FALLBACK", "1");
            cmd.env("TOKENIZERS_PARALLELISM", "false");

            let app_out = app_clone.clone();
            let cid_out = cid.clone();
            let mut base_percent = 0;
            let active = job.process.clone();
            let stdout = move |line: &str| {
                if active.check_active().is_ok() {
                    report_progress(&app_out, &cid_out, line.trim(), &mut base_percent);
                }
            };
            let app_err = app_clone.clone();
            let cid_err = cid.clone();
            let active = job.process.clone();
            let stderr = move |line: &str| {
                if active.check_active().is_ok() {
                    emit_progress(&app_err, &cid_err, "train", 25, line.trim());
                }
            };

            let result = super::job::run(&job.process, cmd, stdout, stderr);
            if job.process.check_active().is_err() {
                return;
            }
            match result.and_then(|()| publish_model(staging.path(), &output_dir)) {
                Ok(model_path) => {
                    let _ = app_clone.emit(
                        "tts-finetune-done",
                        FinetuneDone {
                            character_id: cid,
                            model_path,
                        },
                    );
                }
                Err(error) => {
                    let _ = app_clone.emit(
                        "tts-finetune-error",
                        FinetuneError {
                            character_id: cid,
                            error,
                        },
                    );
                }
            }
        })
        .map(|_| ())
        .map_err(|err| format!("Cannot start TTS training: {err}"))
}

fn resolve_training_dir(output_dir: &Path, requested: &Path) -> Result<PathBuf, String> {
    // Relative UI paths are profile-relative, never relative to the launcher.
    let default = output_dir.join("train");
    let candidate = if requested.is_absolute() && requested.join("metadata.list").is_file() {
        requested.to_owned()
    } else if requested.is_absolute() && requested.join("train/metadata.list").is_file() {
        requested.join("train")
    } else {
        default
    };
    if !candidate.join("metadata.list").is_file() {
        return Err(
            "Training data must contain metadata.list. Generate training data first.".into(),
        );
    }
    Ok(candidate)
}

fn publish_model(staging: &Path, output_dir: &Path) -> Result<String, String> {
    let file = staging.join("s2Gv4.pth");
    if !fs::symlink_metadata(&file).is_ok_and(|meta| meta.is_file() && meta.len() > 0) {
        return Err("Training completed without a new model. Check training output.".into());
    }
    let destination = output_dir.join("s2Gv4.pth");
    tempfile::TempPath::try_from_path(file)
        .map_err(|err| format!("Cannot prepare trained model: {err}"))?
        .persist(&destination)
        .map_err(|err| format!("Cannot save trained model: {err}"))?;
    Ok(destination.to_string_lossy().into_owned())
}

fn report_progress(app: &AppHandle, cid: &str, text: &str, percent: &mut u8) {
    if let Some(json) = text.strip_prefix("PROGRESS::") {
        if let Ok(event) = serde_json::from_str::<serde_json::Value>(json) {
            let step = event
                .get("step")
                .and_then(|s| s.as_str())
                .unwrap_or("preprocess");
            *percent = event
                .get("percent")
                .and_then(|p| p.as_u64())
                .unwrap_or(0)
                .min(100) as u8;
            let mut progress = FinetuneProgress::new(cid, step, *percent, "");
            progress.device = event
                .get("device")
                .and_then(|value| value.as_str())
                .map(str::to_string);
            let _ = app.emit("tts-finetune-progress", progress);
            return;
        }
    }
    if text.contains("Step 1/4") {
        *percent = 0;
    } else if text.contains("Step 2/4") || text.contains("HuBERT:") {
        *percent = 5;
    } else if text.contains("Step 3/4") {
        *percent = 15;
    } else if text.contains("Step 4/4") {
        *percent = 20;
    } else if let Some((_, rest)) = text.split_once("Epoch:") {
        let epoch = rest
            .trim()
            .split(['/', ' '])
            .next()
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(0.0);
        *percent = (25.0 + (epoch / 30.0) * 70.0).min(95.0) as u8;
    }
    emit_progress(
        app,
        cid,
        if *percent < 25 { "preprocess" } else { "train" },
        *percent,
        text,
    );
}

pub(crate) fn collect_and_start_finetune(
    app: AppHandle,
    character_id: String,
) -> Result<(), String> {
    let voices = voices_dir();
    let train_dir = voices.join(&character_id).join("train");
    if !train_dir.join("metadata.list").exists() {
        return Err("No training data. Generate it first.".to_string());
    }
    start_finetune(app, character_id, train_dir)
}

pub(crate) fn check_finetune_status(character_id: &str) -> Option<String> {
    let p = voices_dir().join(character_id).join("s2Gv4.pth");
    fs::symlink_metadata(&p)
        .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
        .then(|| p.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_or_empty_training_output_does_not_replace_the_previous_model() {
        let root = tempfile::tempdir().unwrap();
        let staging = tempfile::tempdir_in(root.path()).unwrap();
        let current = root.path().join("s2Gv4.pth");
        let next = staging.path().join("s2Gv4.pth");
        fs::write(&current, b"previous").unwrap();
        assert!(publish_model(staging.path(), root.path()).is_err());
        fs::write(&next, b"").unwrap();
        assert!(publish_model(staging.path(), root.path()).is_err());
        assert_eq!(fs::read(&current).unwrap(), b"previous");
        fs::write(&next, b"trained fixture").unwrap();
        publish_model(staging.path(), root.path()).unwrap();
        assert_eq!(fs::read(&current).unwrap(), b"trained fixture");
    }

    #[test]
    fn relative_training_path_resolves_to_profile_and_rejects_directory_as_metadata() {
        let root = tempfile::tempdir().unwrap();
        let train = root.path().join("train");
        fs::create_dir_all(train.join("metadata.list")).unwrap();
        assert!(resolve_training_dir(root.path(), Path::new("relative")).is_err());
        fs::remove_dir(train.join("metadata.list")).unwrap();
        fs::write(train.join("metadata.list"), b"placeholder").unwrap();
        assert_eq!(
            resolve_training_dir(root.path(), Path::new("relative")).unwrap(),
            train
        );
    }
}
