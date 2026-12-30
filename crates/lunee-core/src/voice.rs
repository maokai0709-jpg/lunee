use std::{
    ffi::OsString,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime},
};

use base64::Engine;
use futures_util::StreamExt;
use lunee_agent_api::{
    process::{Process, SpawnSpec},
    AgentError, Result, WireLog,
};
use lunee_proto::{
    rpc::{
        ErrorCode, ServerEvent, VoiceCleanupParams, VoiceCleanupResult, VoiceModelInfo,
        VoiceSettings, VoiceStatus, VoiceTranscribeParams, VoiceTranscribeResult,
    },
    RawDirection, RawEntry,
};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex as AsyncMutex, RwLock};

use crate::{bad_request, internal, locations::Moved};

mod assets;
mod download;
mod transcribe;
use assets::{
    crispasr_runtime_asset, find_model, find_punctuation_model, find_sherpa_runtime,
    sherpa_runtime_asset,
};
use download::run_downloads;
use transcribe::{
    model_hotwords, punctuate, request_cleanup, strip_sensevoice_tags, transcribe_endpoint,
    transcribe_local_cli,
};

mod crispasr;
mod hardware;
mod native;
mod postprocess;
#[cfg(windows)]
mod windows;

pub(crate) use postprocess::fold_legacy_terms;

const MAX_AUDIO_BYTES: usize = 16 * 1024 * 1024;
const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(120);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_TERMS: usize = 500;
pub(crate) const CLEANUP_MODEL_ID: &str = "cleanup-qwen3-4b";

#[derive(Clone, Copy)]
enum ArchiveKind {
    TarBz2,
    TarGz,
    #[cfg_attr(not(windows), allow(dead_code))]
    Zip,
    RawFile(&'static str),
}

#[derive(Clone, Copy)]
struct Asset {
    name: &'static str,
    url: &'static str,
    sha256: &'static str,
    bytes: u64,
    archive: ArchiveKind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EngineKind {
    SherpaOnnx,
    CrispAsr,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ModelKind {
    Qwen3Asr17B,
    Qwen3Asr06B,
    FunAsrNano,
    SenseVoice,
}

struct ModelPreset {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    engine: EngineKind,
    kind: ModelKind,
    /// Accepts a recognition language instead of always detecting it.
    language_hint: bool,
    native_punctuation: bool,
    asr: Asset,
    companion: Option<Asset>,
}

const SILERO_VAD_ONNX: Asset = Asset {
    name: "vad",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
    sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
    bytes: 643_854,
    archive: ArchiveKind::RawFile("silero_vad.onnx"),
};

const SILERO_VAD_GGML: Asset = Asset {
    name: "vad",
    url: "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin",
    sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
    bytes: 885_098,
    archive: ArchiveKind::RawFile("ggml-silero-v6.2.0.bin"),
};

const CLEANUP_MODEL_NAME: &str = "Qwen3-4B Instruct (Q4_K_M)";

const CLEANUP_LOCAL_MODEL: Asset = Asset {
    name: "cleanup",
    url: "https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    sha256: "3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597",
    bytes: 2_497_281_120,
    archive: ArchiveKind::RawFile("Qwen3-4B-Instruct-2507-Q4_K_M.gguf"),
};

const ASR_GPU_HEADROOM_BYTES: u64 = 3_500 * 1024 * 1024;
const CLEANUP_GPU_HEADROOM_BYTES: u64 = 3_400 * 1024 * 1024;
const WARMUP_COEXIST_VRAM_BYTES: u64 = 3_600 * 1024 * 1024;
const LOCAL_CLEANUP_TIMEOUT: Duration = Duration::from_secs(15);
const ENDPOINT_CLEANUP_TIMEOUT: Duration = Duration::from_secs(20);

const MODELS: [ModelPreset; 4] = [
    ModelPreset {
        id: "qwen3-asr-1.7b",
        name: "Qwen3-ASR 1.7B (Q8_0)",
        description: "Recommended high-accuracy multilingual dictation with GPU acceleration and glossary support.",
        engine: EngineKind::CrispAsr,
        kind: ModelKind::Qwen3Asr17B,
        language_hint: true,
        native_punctuation: true,
        asr: Asset {
            name: "model",
            url: "https://huggingface.co/cstr/qwen3-asr-1.7b-GGUF/resolve/main/qwen3-asr-1.7b-q8_0.gguf",
            sha256: "9851ab996591a2d0cb0efb216002764b509c86bd40c95e613d7b65b8e69c8a6e",
            bytes: 2_506_723_200,
            archive: ArchiveKind::RawFile("qwen3-asr-1.7b-q8_0.gguf"),
        },
        companion: None,
    },
    ModelPreset {
        id: "qwen3-asr",
        name: "Qwen3-ASR 0.6B (int8)",
        description: "Compact multilingual dictation with built-in punctuation and glossary support.",
        engine: EngineKind::SherpaOnnx,
        kind: ModelKind::Qwen3Asr06B,
        language_hint: false,
        native_punctuation: true,
        asr: Asset {
            name: "model",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2",
            sha256: "393f8a14e2f5fb96746aaab342997a40641001fbd5bf9592a080a8329178ee96",
            bytes: 878_702_423,
            archive: ArchiveKind::TarBz2,
        },
        companion: None,
    },
    ModelPreset {
        id: "funasr-nano",
        name: "Fun-ASR-Nano (int8)",
        description: "Lightweight Chinese-English dictation with built-in punctuation and glossary support.",
        engine: EngineKind::SherpaOnnx,
        kind: ModelKind::FunAsrNano,
        language_hint: true,
        native_punctuation: true,
        asr: Asset {
            name: "model",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-funasr-nano-int8-2025-12-30.tar.bz2",
            sha256: "eb43d7ccc2e86b243f6a03b7df361033dda66db9523d1a92bf6aca2b50c9476b",
            bytes: 841_730_611,
            archive: ArchiveKind::TarBz2,
        },
        companion: None,
    },
    ModelPreset {
        id: "sense-voice",
        name: "SenseVoice-Small + Punctuation",
        description: "Fastest low-memory multilingual dictation with a separate Chinese and English punctuation model.",
        engine: EngineKind::SherpaOnnx,
        kind: ModelKind::SenseVoice,
        language_hint: true,
        native_punctuation: false,
        asr: Asset {
            name: "model",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
            sha256: "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e",
            bytes: 163_002_883,
            archive: ArchiveKind::TarBz2,
        },
        companion: Some(Asset {
            name: "punctuation",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/punctuation-models/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8.tar.bz2",
            sha256: "c0d5aa5f8eeb686032345e180bedf39319dc2e0556781c6264bcadba8328a6e1",
            bytes: 64_717_756,
            archive: ArchiveKind::TarBz2,
        }),
    },
];

impl ModelPreset {
    fn dir(&self, root: &Path) -> PathBuf {
        root.join("models").join(self.id)
    }

    fn download_bytes(&self) -> u64 {
        self.asr.bytes + self.companion.as_ref().map_or(0, |asset| asset.bytes)
    }

    fn gpu_accelerated(&self) -> bool {
        !matches!(self.engine, EngineKind::SherpaOnnx)
    }
}

fn default_preset() -> &'static ModelPreset {
    MODELS
        .iter()
        .find(|model| model.id == "sense-voice")
        .unwrap_or(&MODELS[0])
}

fn model_preset(id: Option<&str>) -> Result<&'static ModelPreset> {
    match id {
        None => Ok(default_preset()),
        Some(id) => MODELS
            .iter()
            .find(|model| model.id == id)
            .ok_or_else(|| bad_request(format!("Unknown voice model: {id}"))),
    }
}

fn active_preset(settings: &VoiceSettings) -> &'static ModelPreset {
    model_preset(settings.model_id.as_deref()).unwrap_or_else(|_| default_preset())
}

/// What recognises speech with these settings, for the log.
pub(crate) fn engine_name(settings: &VoiceSettings) -> String {
    if postprocess::non_empty(&settings.endpoint_url).is_some() {
        "endpoint".into()
    } else {
        format!("local {}", active_preset(settings).id)
    }
}

/// Length in milliseconds and peak level (0 to 1) of a base64 16 kHz 16-bit mono WAV clip.
pub(crate) fn audio_level(base64: &str) -> Option<(u64, f32)> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64.trim())
        .ok()?;
    let samples = bytes.get(44..)?;
    let peak = samples
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| i16::from_le_bytes(*pair).unsigned_abs())
        .max()
        .unwrap_or(0);
    Some(((samples.len() / 32) as u64, f32::from(peak) / 32768.0))
}

fn runtime_dir(root: &Path, engine: EngineKind) -> PathBuf {
    match engine {
        EngineKind::SherpaOnnx => root.join("runtime"),
        EngineKind::CrispAsr => root.join("runtime-crispasr"),
    }
}

fn vad_dir(root: &Path) -> PathBuf {
    root.join("vad")
}

fn cleanup_dir(root: &Path) -> PathBuf {
    root.join("cleanup")
}

fn vad_asset_for(engine: EngineKind) -> &'static Asset {
    match engine {
        EngineKind::SherpaOnnx => &SILERO_VAD_ONNX,
        EngineKind::CrispAsr => &SILERO_VAD_GGML,
    }
}

fn find_vad_model(root: &Path, engine: EngineKind) -> Option<PathBuf> {
    let name = match engine {
        EngineKind::SherpaOnnx => "silero_vad.onnx",
        EngineKind::CrispAsr => "ggml-silero-v6.2.0.bin",
    };
    let path = vad_dir(root).join(name);
    path.is_file().then_some(path)
}

fn find_cleanup_model(root: &Path) -> Option<PathBuf> {
    let path = cleanup_dir(root).join("Qwen3-4B-Instruct-2507-Q4_K_M.gguf");
    path.is_file().then_some(path)
}

fn runtime_asset_for(engine: EngineKind) -> Option<Asset> {
    match engine {
        EngineKind::SherpaOnnx => sherpa_runtime_asset(),
        EngineKind::CrispAsr => crispasr_runtime_asset(),
    }
}

fn expected_accelerator_for(engine: EngineKind) -> hardware::Accelerator {
    let detected = hardware::detect_accelerator();
    match engine {
        EngineKind::SherpaOnnx => hardware::Accelerator::Cpu,
        EngineKind::CrispAsr => {
            #[cfg(target_os = "linux")]
            {
                if detected == hardware::Accelerator::Cuda && !hardware::has_system_cuda12_runtime()
                {
                    return if hardware::has_vulkan() {
                        hardware::Accelerator::Vulkan
                    } else {
                        hardware::Accelerator::Cpu
                    };
                }
            }
            detected
        }
    }
}

#[derive(Default)]
pub(crate) struct VoiceManager {
    assets: Arc<RwLock<()>>,
    installing: AtomicBool,
    last_error: Mutex<Option<String>>,
    accel_state: Arc<Mutex<AccelReport>>,
    crisp_lib: Arc<Mutex<Option<Arc<crispasr::CrispLibrary>>>>,
    warm: Arc<AsyncMutex<Option<WarmAsr>>>,
    warm_cleanup: Arc<AsyncMutex<Option<WarmCleanup>>>,
}

#[derive(Default, Clone)]
struct AccelReport {
    asr_backend: Option<hardware::Accelerator>,
    asr_warning: Option<String>,
    cleanup_backend: Option<hardware::Accelerator>,
    cleanup_warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum WarmAsrKey {
    Sherpa {
        lib_path: PathBuf,
        model_id: &'static str,
        files: Vec<PathBuf>,
        punct_model: Option<PathBuf>,
        vad_model: Option<PathBuf>,
        language: Option<&'static str>,
        hotwords: String,
        threads: i32,
    },
    CrispAsr {
        lib_path: PathBuf,
        model_label: &'static str,
        model_path: PathBuf,
        vad_model: Option<PathBuf>,
        threads: i32,
    },
}

enum WarmAsrEngine {
    Sherpa(native::NativeEngine),
    CrispAsr(crispasr::CrispAsrEngine),
}

struct WarmAsr {
    key: WarmAsrKey,
    engine: WarmAsrEngine,
    last_used: Instant,
}

#[derive(Clone, PartialEq, Eq)]
struct WarmCleanupKey {
    lib_path: PathBuf,
    model_path: PathBuf,
    threads: i32,
}

struct WarmCleanup {
    key: WarmCleanupKey,
    engine: crispasr::CrispChatEngine,
    last_used: Instant,
}

struct Runtime {
    binary: PathBuf,
    lib_dirs: Vec<PathBuf>,
}

#[derive(Clone)]
pub(super) enum ModelFiles {
    SenseVoice {
        model: PathBuf,
        tokens: PathBuf,
    },
    Qwen3Asr {
        frontend: PathBuf,
        encoder: PathBuf,
        decoder: PathBuf,
        tokenizer: PathBuf,
    },
    FunAsrNano {
        encoder_adaptor: PathBuf,
        llm: PathBuf,
        embedding: PathBuf,
        tokenizer: PathBuf,
    },
    Qwen3Asr17B {
        model: PathBuf,
    },
}

struct InstallProgress<'a>(&'a AtomicBool);

impl Drop for InstallProgress<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn has_runtime(root: &Path, engine: EngineKind) -> bool {
    match engine {
        EngineKind::SherpaOnnx => find_sherpa_runtime(root).is_some(),
        EngineKind::CrispAsr => {
            crispasr::find_library(&runtime_dir(root, EngineKind::CrispAsr)).is_some()
        }
    }
}

fn is_model_files_installed(root: &Path, model: &ModelPreset) -> bool {
    let dir = model.dir(root);
    find_model(&dir, model.kind).is_some()
        && match model.kind {
            ModelKind::SenseVoice => find_punctuation_model(&dir).is_some(),
            _ => true,
        }
}

fn is_raw_asset_complete(dir: &Path, asset: &Asset) -> bool {
    match asset.archive {
        ArchiveKind::RawFile(filename) => dir
            .join(filename)
            .metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() == asset.bytes),
        _ => false,
    }
}

fn missing_model_assets(root: &Path, model: &ModelPreset) -> (bool, bool) {
    let dir = model.dir(root);
    let missing_primary = match model.kind {
        ModelKind::Qwen3Asr17B => !is_raw_asset_complete(&dir, &model.asr),
        _ => find_model(&dir, model.kind).is_none(),
    };
    let missing_companion = match (&model.companion, model.kind) {
        (Some(_), ModelKind::SenseVoice) => {
            missing_primary || find_punctuation_model(&dir).is_none()
        }
        _ => false,
    };
    (missing_primary, missing_companion)
}

fn remaining_download_bytes(root: &Path, model: &ModelPreset) -> u64 {
    let runtime_extra = if has_runtime(root, model.engine) {
        0
    } else {
        runtime_asset_for(model.engine).map_or(0, |a| a.bytes)
    };
    let vad_extra = if find_vad_model(root, model.engine).is_some() {
        0
    } else {
        vad_asset_for(model.engine).bytes
    };
    let (missing_primary, missing_companion) = missing_model_assets(root, model);
    let primary_extra = if missing_primary { model.asr.bytes } else { 0 };
    let companion_extra = if missing_companion {
        model.companion.as_ref().map_or(0, |c| c.bytes)
    } else {
        0
    };
    primary_extra + companion_extra + runtime_extra + vad_extra
}

impl VoiceManager {
    pub(crate) fn status(&self, root: &Path, settings: &VoiceSettings) -> VoiceStatus {
        let active = active_preset(settings);
        let models: Vec<_> = MODELS
            .iter()
            .filter(|model| {
                runtime_asset_for(model.engine).is_some()
                    || is_model_files_installed(root, model)
                    || dir_size(&model.dir(root)) > 0
            })
            .map(|model| {
                let dir = model.dir(root);
                let files_ready = is_model_files_installed(root, model);
                let runtime_ready = has_runtime(root, model.engine);
                let download_bytes = if files_ready && runtime_ready {
                    model.download_bytes()
                } else {
                    remaining_download_bytes(root, model)
                };
                VoiceModelInfo {
                    id: model.id.into(),
                    name: model.name.into(),
                    description: model.description.into(),
                    download_bytes,
                    installed: files_ready && runtime_ready,
                    installed_bytes: dir_size(&dir),
                    active: model.id == active.id,
                    native_punctuation: model.native_punctuation,
                    gpu_accelerated: model.gpu_accelerated(),
                }
            })
            .collect();

        let active_runtime = has_runtime(root, active.engine);
        let active_files = is_model_files_installed(root, active);
        let installed = active_files && active_runtime;
        let active_vad = find_vad_model(root, active.engine).is_some();
        let active_runtime_asset = runtime_asset_for(active.engine);
        let endpoint = postprocess::non_empty(&settings.endpoint_url);
        let mode = if endpoint.is_some() {
            "endpoint"
        } else if installed {
            "local"
        } else {
            "uninstalled"
        };

        let cleanup_mode = postprocess::CleanupMode::resolve(settings);
        let cleanup_provider = postprocess::CleanupProvider::resolve(settings);
        let crisp_runtime_asset = crispasr_runtime_asset();
        let crisp_runtime_ready = has_runtime(root, EngineKind::CrispAsr);
        let cleanup_model_ready = is_raw_asset_complete(&cleanup_dir(root), &CLEANUP_LOCAL_MODEL);
        let cleanup_installed = crisp_runtime_ready && cleanup_model_ready;
        let cleanup_download_bytes = if cleanup_model_ready {
            0
        } else {
            CLEANUP_LOCAL_MODEL.bytes
        } + if crisp_runtime_ready {
            0
        } else {
            crisp_runtime_asset.as_ref().map_or(0, |a| a.bytes)
        };
        let cleanup_ready = match cleanup_mode {
            postprocess::CleanupMode::Off => false,
            postprocess::CleanupMode::Clean | postprocess::CleanupMode::Polish => {
                match cleanup_provider {
                    postprocess::CleanupProvider::Local => cleanup_installed,
                    postprocess::CleanupProvider::Endpoint => {
                        postprocess::non_empty(&settings.cleanup_url).is_some()
                    }
                }
            }
        };

        let accel_report = self.accel_state.lock().unwrap().clone();
        let (reported_accel, accelerator_verified) = if active.gpu_accelerated() {
            match accel_report.asr_backend {
                Some(verified) => (verified, true),
                None => (expected_accelerator_for(active.engine), false),
            }
        } else if cleanup_ready && cleanup_provider == postprocess::CleanupProvider::Local {
            match accel_report.cleanup_backend {
                Some(verified) => (verified, true),
                None => (expected_accelerator_for(EngineKind::CrispAsr), false),
            }
        } else {
            (hardware::detect_accelerator(), false)
        };
        let accelerator_warning = match (accel_report.asr_warning, accel_report.cleanup_warning) {
            (Some(a), Some(b)) if a != b => Some(format!("{a} {b}")),
            (Some(a), _) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };

        VoiceStatus {
            supported: active_runtime_asset.is_some(),
            installed,
            installing: self.installing.load(Ordering::Acquire),
            ready: endpoint.is_some() || installed,
            mode: mode.into(),
            model_name: active.name.into(),
            download_bytes: remaining_download_bytes(root, active),
            installed_bytes: dir_size(root),
            error: self.last_error.lock().unwrap().clone(),
            active_model_id: active.id.into(),
            models,
            language_hint: endpoint.is_some() || active.language_hint,
            cleanup: cleanup_ready,
            accelerator: reported_accel.id().into(),
            accelerator_label: reported_accel.label().into(),
            accelerator_verified,
            accelerator_warning,
            vad_installed: endpoint.is_some() || active_vad,
            cleanup_mode: cleanup_mode.as_str().into(),
            cleanup_provider: cleanup_provider.as_str().into(),
            cleanup_supported: crisp_runtime_asset.is_some(),
            cleanup_installed,
            cleanup_download_bytes: if cleanup_installed {
                CLEANUP_LOCAL_MODEL.bytes
            } else {
                cleanup_download_bytes
            },
            cleanup_installed_bytes: dir_size(&cleanup_dir(root)),
            cleanup_model_name: CLEANUP_MODEL_NAME.into(),
        }
    }

    /// `root` is read once the voice files are held, so a folder move cannot slip in between.
    pub(crate) async fn install<F>(
        &self,
        root: impl FnOnce() -> Result<PathBuf>,
        settings: &VoiceSettings,
        model_id: Option<&str>,
        publish: F,
    ) -> Result<VoiceStatus>
    where
        F: Fn(ServerEvent) + Send + Sync + 'static,
    {
        let is_cleanup = model_id == Some(CLEANUP_MODEL_ID);
        let (engine, preset) = if is_cleanup {
            (EngineKind::CrispAsr, None)
        } else {
            let model = match model_id {
                Some(id) => model_preset(Some(id))?,
                None => active_preset(settings),
            };
            (model.engine, Some(model))
        };
        let runtime = runtime_asset_for(engine).ok_or_else(|| {
            bad_request("Automatic local voice installation is not available for this platform")
        })?;
        let _guard = self.assets.try_write().map_err(|_| assets_busy())?;
        let root = root()?;
        self.unload().await;
        cleanup_stale_temp(&root, None);
        self.installing.store(true, Ordering::Release);
        let progress = InstallProgress(&self.installing);
        *self.last_error.lock().unwrap() = None;
        let result = if let Some(model) = preset {
            self.install_asr_inner(&root, &runtime, model, &publish)
                .await
        } else {
            self.install_cleanup_inner(&root, &runtime, &publish).await
        };
        drop(progress);
        match result {
            Ok(total_bytes) => {
                publish(ServerEvent::VoiceProgress {
                    stage: "ready".into(),
                    downloaded_bytes: total_bytes,
                    total_bytes,
                    done: true,
                    error: None,
                });
                Ok(self.status(&root, settings))
            }
            Err(error) => {
                *self.last_error.lock().unwrap() = Some(error.message.clone());
                publish(ServerEvent::VoiceProgress {
                    stage: "error".into(),
                    downloaded_bytes: 0,
                    total_bytes: 0,
                    done: true,
                    error: Some(error.message.clone()),
                });
                Err(error)
            }
        }
    }

    async fn install_asr_inner<F>(
        &self,
        root: &Path,
        runtime: &Asset,
        model: &ModelPreset,
        publish: &F,
    ) -> Result<u64>
    where
        F: Fn(ServerEvent) + Send + Sync,
    {
        fs::create_dir_all(root).map_err(internal)?;
        check_subdir(root, Path::new("models"))?;
        let dir = model.dir(root);
        check_subdir(root, &Path::new("models").join(model.id))?;
        let mut downloads: Vec<(&Asset, PathBuf, Option<EngineKind>)> = Vec::new();
        if !has_runtime(root, model.engine) {
            downloads.push((runtime, runtime_dir(root, model.engine), Some(model.engine)));
        }
        let (missing_primary, missing_companion) = missing_model_assets(root, model);
        if missing_primary {
            downloads.push((&model.asr, dir.clone(), None));
        }
        if let (Some(companion), true) = (&model.companion, missing_companion) {
            let dest = match model.kind {
                ModelKind::SenseVoice => dir.join("punct"),
                _ => dir.clone(),
            };
            downloads.push((companion, dest, None));
        }
        let vad = vad_asset_for(model.engine);
        if find_vad_model(root, model.engine).is_none() {
            downloads.push((vad, vad_dir(root), None));
        }

        let total_bytes = run_downloads(root, &downloads, publish).await?;

        if !has_runtime(root, model.engine) || !is_model_files_installed(root, model) {
            return Err(internal(
                "Downloaded voice archives did not contain the expected binary and model files",
            ));
        }
        Ok(total_bytes)
    }

    async fn install_cleanup_inner<F>(
        &self,
        root: &Path,
        runtime: &Asset,
        publish: &F,
    ) -> Result<u64>
    where
        F: Fn(ServerEvent) + Send + Sync,
    {
        fs::create_dir_all(root).map_err(internal)?;
        check_subdir(root, Path::new("cleanup"))?;
        let mut downloads: Vec<(&Asset, PathBuf, Option<EngineKind>)> = Vec::new();
        if !has_runtime(root, EngineKind::CrispAsr) {
            downloads.push((
                runtime,
                runtime_dir(root, EngineKind::CrispAsr),
                Some(EngineKind::CrispAsr),
            ));
        }
        if !is_raw_asset_complete(&cleanup_dir(root), &CLEANUP_LOCAL_MODEL) {
            downloads.push((&CLEANUP_LOCAL_MODEL, cleanup_dir(root), None));
        }
        let total_bytes = run_downloads(root, &downloads, publish).await?;
        if !has_runtime(root, EngineKind::CrispAsr) || find_cleanup_model(root).is_none() {
            return Err(internal("Downloaded local polishing files were incomplete"));
        }
        Ok(total_bytes)
    }

    pub(crate) async fn uninstall(
        &self,
        root: impl FnOnce() -> Result<PathBuf>,
        settings: &VoiceSettings,
        model_id: Option<&str>,
    ) -> Result<VoiceStatus> {
        let _guard = self.assets.try_write().map_err(|_| assets_busy())?;
        let root = &root()?;
        self.unload().await;
        *self.last_error.lock().unwrap() = None;
        if let Some(CLEANUP_MODEL_ID) = model_id {
            check_subdir(root, Path::new("cleanup"))?;
            remove_dir(&cleanup_dir(root)).map_err(internal)?;
            prune_unused_runtimes(root)?;
        } else if let Some(id) = model_id {
            let model = model_preset(Some(id))?;
            check_subdir(root, Path::new("models"))?;
            remove_dir(&model.dir(root)).map_err(internal)?;
            prune_unused_runtimes(root)?;
        } else {
            remove_dir(root).map_err(internal)?;
        }
        Ok(self.status(root, settings))
    }

    pub(crate) async fn unload(&self) {
        *self.warm.lock().await = None;
        *self.warm_cleanup.lock().await = None;
        *self.crisp_lib.lock().unwrap() = None;
        *self.accel_state.lock().unwrap() = AccelReport::default();
    }

    /// Runs `move_files` while nothing reads or writes the voice files, reporting its progress.
    pub(crate) async fn relocate<F>(
        &self,
        move_files: impl FnOnce(&mut dyn FnMut(u64, u64)) -> Result<Option<Moved>> + Send + 'static,
        publish: F,
    ) -> Result<Option<Moved>>
    where
        F: Fn(ServerEvent) + Send + Sync + 'static,
    {
        let _guard = self.assets.try_write().map_err(|_| assets_busy())?;
        self.unload().await;
        let publish = Arc::new(publish);
        let report = Arc::clone(&publish);
        let result = tokio::task::spawn_blocking(move || {
            let mut reported = 0;
            move_files(&mut |copied, total| {
                if copied - reported >= 16 << 20 || copied == total {
                    reported = copied;
                    report(ServerEvent::VoiceProgress {
                        stage: "moving".into(),
                        downloaded_bytes: copied,
                        total_bytes: total,
                        done: false,
                        error: None,
                    });
                }
            })
        })
        .await
        .map_err(internal)
        .and_then(|result| result);
        if result.as_ref().is_ok_and(Option::is_none) {
            return result;
        }
        publish(ServerEvent::VoiceProgress {
            stage: "moving".into(),
            downloaded_bytes: 0,
            total_bytes: 0,
            done: true,
            error: result.as_ref().err().map(|error| error.message.clone()),
        });
        result
    }

    pub(crate) async fn evict_idle(&self, max_idle: Duration) {
        let mut evicted_any = false;
        if let Ok(mut warm) = self.warm.try_lock() {
            if warm
                .as_ref()
                .is_some_and(|engine| engine.last_used.elapsed() >= max_idle)
            {
                *warm = None;
                evicted_any = true;
            }
        }
        if let Ok(mut cleanup) = self.warm_cleanup.try_lock() {
            if cleanup
                .as_ref()
                .is_some_and(|engine| engine.last_used.elapsed() >= max_idle)
            {
                *cleanup = None;
                evicted_any = true;
            }
        }
        // Release shared CrispASR DLL handle once neither ASR nor cleanup holds a session.
        if evicted_any {
            let asr_free = self.warm.try_lock().is_ok_and(|g| g.is_none());
            let cleanup_free = self.warm_cleanup.try_lock().is_ok_and(|g| g.is_none());
            if asr_free && cleanup_free {
                *self.crisp_lib.lock().unwrap() = None;
            }
        }
    }

    pub(crate) fn warmup(
        &self,
        root: PathBuf,
        settings: VoiceSettings,
        context_terms: Option<Vec<String>>,
    ) {
        let Ok(asset_guard) = Arc::clone(&self.assets).try_read_owned() else {
            return;
        };
        let effective_context = if settings.developer_terms {
            postprocess::sanitize_context_terms(context_terms.as_deref())
        } else {
            Vec::new()
        };
        let language = normalize_language(settings.language.as_deref());
        let asr_target = if postprocess::non_empty(&settings.endpoint_url).is_some() {
            None
        } else {
            warm_asr_key(&root, &settings, language, &effective_context)
        };
        let cleanup_target = warm_cleanup_key(&root, &settings);
        if asr_target.is_none() && cleanup_target.is_none() {
            return;
        }

        let asr_needs_load = match &asr_target {
            Some((key, _, _)) => match self.warm.try_lock() {
                Ok(mut guard) => match guard.as_mut() {
                    Some(existing) if existing.key == *key => {
                        existing.last_used = Instant::now();
                        false
                    }
                    _ => true,
                },
                Err(_) => false,
            },
            None => false,
        };
        let cleanup_needs_load = match &cleanup_target {
            Some(key) => match self.warm_cleanup.try_lock() {
                Ok(mut guard) => match guard.as_mut() {
                    Some(existing) if existing.key == *key => {
                        existing.last_used = Instant::now();
                        false
                    }
                    _ => true,
                },
                Err(_) => false,
            },
            None => false,
        };
        if !asr_needs_load && !cleanup_needs_load {
            return;
        }

        let warm = Arc::clone(&self.warm);
        let warm_cleanup = Arc::clone(&self.warm_cleanup);
        let crisp_lib = Arc::clone(&self.crisp_lib);
        let accel_state = Arc::clone(&self.accel_state);
        let asset_guard = Arc::new(asset_guard);
        tokio::spawn(async move {
            if let (true, Some((key, files, engine_kind))) = (asr_needs_load, asr_target) {
                if let WarmAsrKey::CrispAsr { lib_path, .. } = &key {
                    if let Some(dir) = lib_path.parent() {
                        if hardware::cuda_free_vram_bytes(dir)
                            .is_some_and(|free| free < ASR_GPU_HEADROOM_BYTES)
                        {
                            *warm_cleanup.lock().await = None;
                        }
                    }
                }
                let mut guard = warm.lock_owned().await;
                if guard.as_ref().is_none_or(|existing| existing.key != key) {
                    *guard = None;
                    let guard_ref = Arc::clone(&asset_guard);
                    let crisp_ref = Arc::clone(&crisp_lib);
                    let accel_ref = Arc::clone(&accel_state);
                    let loaded = tokio::task::spawn_blocking(move || {
                        let _asset_guard = guard_ref;
                        load_warm_asr(key, files, engine_kind, &crisp_ref, &accel_ref)
                    })
                    .await;
                    if let Ok(Ok(engine)) = loaded {
                        *guard = Some(engine);
                    }
                } else if let Some(existing) = guard.as_mut() {
                    existing.last_used = Instant::now();
                }
            }
            if let (true, Some(cleanup_key)) = (cleanup_needs_load, cleanup_target) {
                // Only co-load the local polishing model during warmup when plenty of free VRAM
                // remains after ASR; otherwise let cleanup swap in on demand without WDDM spill.
                let can_coexist = cleanup_key
                    .lib_path
                    .parent()
                    .and_then(hardware::cuda_free_vram_bytes)
                    .is_none_or(|free| free >= WARMUP_COEXIST_VRAM_BYTES);
                if can_coexist {
                    let mut guard = warm_cleanup.lock_owned().await;
                    if guard
                        .as_ref()
                        .is_none_or(|existing| existing.key != cleanup_key)
                    {
                        *guard = None;
                        let guard_ref = Arc::clone(&asset_guard);
                        let crisp_ref = Arc::clone(&crisp_lib);
                        let accel_ref = Arc::clone(&accel_state);
                        let loaded = tokio::task::spawn_blocking(move || {
                            let _asset_guard = guard_ref;
                            load_warm_cleanup(cleanup_key, &crisp_ref, &accel_ref)
                        })
                        .await;
                        if let Ok(Ok(engine)) = loaded {
                            *guard = Some(engine);
                        }
                    } else if let Some(existing) = guard.as_mut() {
                        existing.last_used = Instant::now();
                    }
                }
            }
        });
    }

    pub(crate) async fn transcribe(
        &self,
        root: impl FnOnce() -> Result<PathBuf>,
        settings: &VoiceSettings,
        params: VoiceTranscribeParams,
    ) -> Result<VoiceTranscribeResult> {
        let started = Instant::now();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(params.audio_base64.trim())
            .map_err(|error| bad_request(format!("Invalid base64 audio payload: {error}")))?;
        validate_wav(&bytes)?;

        let language =
            normalize_language(params.language.as_deref().or(settings.language.as_deref()));
        let context_terms = if settings.developer_terms
            && postprocess::non_empty(&settings.endpoint_url).is_none()
        {
            postprocess::sanitize_context_terms(params.context_terms.as_deref())
        } else {
            Vec::new()
        };

        let raw_text = if let Some(endpoint) = postprocess::non_empty(&settings.endpoint_url) {
            transcribe_endpoint(
                &endpoint,
                settings.endpoint_model.as_deref(),
                language,
                bytes,
            )
            .await?
        } else {
            let asset_guard = Arc::new(
                Arc::clone(&self.assets)
                    .try_read_owned()
                    .map_err(|_| assets_busy())?,
            );
            let root = &root()?;
            let model = active_preset(settings);
            let dir = model.dir(root);
            let unavailable = || {
                AgentError::new(
                    ErrorCode::AgentUnavailable,
                    "Local voice model is not installed",
                )
            };
            let files = find_model(&dir, model.kind).ok_or_else(unavailable)?;

            match model.engine {
                EngineKind::CrispAsr => {
                    let lib_path = crispasr::find_library(&runtime_dir(root, EngineKind::CrispAsr))
                        .ok_or_else(unavailable)?;
                    let (_, pcm) = hardware::decode_wav_pcm16_f32(&bytes)?;
                    let model_path = match &files {
                        ModelFiles::Qwen3Asr17B { model } => model.clone(),
                        _ => return Err(unavailable()),
                    };
                    let key = WarmAsrKey::CrispAsr {
                        lib_path,
                        model_label: model.name,
                        model_path,
                        vad_model: find_vad_model(root, EngineKind::CrispAsr),
                        threads: default_threads(),
                    };
                    let vocabulary = postprocess::build_vocabulary(
                        settings,
                        &context_terms,
                        true,
                        24,
                        Some(postprocess::ASR_DEFAULT_HOTWORDS_LIMIT),
                    );
                    self.transcribe_in_process(
                        Arc::clone(&asset_guard),
                        key,
                        files,
                        EngineKind::CrispAsr,
                        bytes,
                        Some(pcm),
                        language,
                        vocabulary,
                    )
                    .await?
                }
                EngineKind::SherpaOnnx => {
                    let runtime = find_sherpa_runtime(root).ok_or_else(unavailable)?;
                    let punct_model = matches!(files, ModelFiles::SenseVoice { .. })
                        .then(|| find_punctuation_model(&dir))
                        .flatten();
                    if let Some(lib_path) = native::find_c_api_lib(&runtime) {
                        let key = WarmAsrKey::Sherpa {
                            lib_path,
                            model_id: model.id,
                            files: files.paths(),
                            punct_model,
                            vad_model: find_vad_model(root, EngineKind::SherpaOnnx),
                            language,
                            hotwords: model_hotwords(&files, settings, &context_terms),
                            threads: default_threads(),
                        };
                        match self
                            .transcribe_in_process(
                                Arc::clone(&asset_guard),
                                key,
                                files.clone(),
                                EngineKind::SherpaOnnx,
                                bytes.clone(),
                                None,
                                language,
                                Vec::new(),
                            )
                            .await
                        {
                            Ok(text) => text,
                            Err(error) if error.code == ErrorCode::BadRequest => return Err(error),
                            Err(_) => {
                                let text = transcribe_local_cli(
                                    root,
                                    &runtime,
                                    &files,
                                    settings,
                                    &context_terms,
                                    language,
                                    &bytes,
                                )
                                .await?;
                                if matches!(files, ModelFiles::SenseVoice { .. }) {
                                    punctuate(root, &runtime, &dir, strip_sensevoice_tags(&text))
                                        .await
                                } else {
                                    text
                                }
                            }
                        }
                    } else {
                        let text = transcribe_local_cli(
                            root,
                            &runtime,
                            &files,
                            settings,
                            &context_terms,
                            language,
                            &bytes,
                        )
                        .await?;
                        if matches!(files, ModelFiles::SenseVoice { .. }) {
                            punctuate(root, &runtime, &dir, strip_sensevoice_tags(&text)).await
                        } else {
                            text
                        }
                    }
                }
            }
        };

        let mut text = postprocess::join_spelled_letters(&strip_sensevoice_tags(&raw_text));
        if settings.remove_fillers {
            text = postprocess::remove_fillers(&text);
        }
        text = postprocess::normalize_tech_text(&text, settings.developer_terms);
        let terms = postprocess::Terms::parse(&settings.terms);
        let text = postprocess::apply_replacements(&text, &terms.replacements);
        Ok(VoiceTranscribeResult {
            text,
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }

    /// Asks the configured local polishing model or OpenAI-compatible chat endpoint to refine a
    /// transcript. Dynamic workspace/agent context terms are sent only to the built-in local model
    /// when developer terms are enabled, and heuristic safety checks reject runaway replies,
    /// language drift, dropped prohibitions, or altered technical tokens.
    pub(crate) async fn cleanup(
        &self,
        root: impl FnOnce() -> Result<PathBuf>,
        settings: &VoiceSettings,
        params: VoiceCleanupParams,
    ) -> Result<VoiceCleanupResult> {
        let mode = match params.mode.as_deref() {
            Some(raw) => postprocess::CleanupMode::parse(raw)?,
            None => postprocess::CleanupMode::resolve(settings),
        };
        if mode == postprocess::CleanupMode::Off || params.text.trim().is_empty() {
            return Ok(VoiceCleanupResult {
                text: params.text,
                changed: false,
                fallback_reason: None,
            });
        }
        let provider = postprocess::CleanupProvider::resolve(settings);
        let terms = postprocess::Terms::parse(&settings.terms);
        let context_terms =
            if provider == postprocess::CleanupProvider::Local && settings.developer_terms {
                postprocess::sanitize_context_terms(params.context_terms.as_deref())
            } else {
                Vec::new()
            };
        let prompt =
            postprocess::cleanup_prompt(settings, &terms, &context_terms, mode, &params.text);
        let framed_input = postprocess::wrap_cleanup_input(&params.text);

        let reply = match provider {
            postprocess::CleanupProvider::Endpoint => {
                let Some(url) = postprocess::non_empty(&settings.cleanup_url) else {
                    return Ok(VoiceCleanupResult {
                        text: params.text,
                        changed: false,
                        fallback_reason: None,
                    });
                };
                match tokio::time::timeout(
                    ENDPOINT_CLEANUP_TIMEOUT,
                    request_cleanup(&url, settings, &prompt, &framed_input),
                )
                .await
                {
                    Ok(res) => res?,
                    Err(_) => {
                        return Ok(VoiceCleanupResult {
                            text: params.text,
                            changed: false,
                            fallback_reason: Some("timeout".into()),
                        });
                    }
                }
            }
            postprocess::CleanupProvider::Local => {
                let asset_guard = Arc::new(
                    Arc::clone(&self.assets)
                        .try_read_owned()
                        .map_err(|_| assets_busy())?,
                );
                let root = root()?;
                let lib_path = crispasr::find_library(&runtime_dir(&root, EngineKind::CrispAsr))
                    .ok_or_else(|| {
                        AgentError::new(
                            ErrorCode::AgentUnavailable,
                            "Local voice polishing runtime is not installed",
                        )
                    })?;
                let model_path = find_cleanup_model(&root).ok_or_else(|| {
                    AgentError::new(
                        ErrorCode::AgentUnavailable,
                        "Local voice polishing model is not installed",
                    )
                })?;
                match tokio::time::timeout(
                    LOCAL_CLEANUP_TIMEOUT,
                    self.run_local_cleanup(
                        asset_guard,
                        WarmCleanupKey {
                            lib_path,
                            model_path,
                            threads: default_threads(),
                        },
                        prompt,
                        framed_input,
                        params.text.chars().count(),
                    ),
                )
                .await
                {
                    Ok(res) => res?,
                    Err(_) => {
                        return Ok(VoiceCleanupResult {
                            text: params.text,
                            changed: false,
                            fallback_reason: Some("timeout".into()),
                        });
                    }
                }
            }
        };

        match postprocess::validate_cleanup_output(&params.text, &reply, mode) {
            Ok(cleaned) => {
                let final_text = postprocess::apply_replacements(
                    &postprocess::normalize_tech_text(cleaned, settings.developer_terms),
                    &terms.replacements,
                );
                let changed = final_text.trim() != params.text.trim();
                Ok(VoiceCleanupResult {
                    text: final_text,
                    changed,
                    fallback_reason: None,
                })
            }
            Err(reason) => Ok(VoiceCleanupResult {
                text: params.text,
                changed: false,
                fallback_reason: Some(reason.into()),
            }),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn transcribe_in_process(
        &self,
        asset_guard: Arc<tokio::sync::OwnedRwLockReadGuard<()>>,
        key: WarmAsrKey,
        files: ModelFiles,
        engine_kind: EngineKind,
        wav_bytes: Vec<u8>,
        pcm: Option<Vec<f32>>,
        language: Option<&'static str>,
        vocabulary: Vec<String>,
    ) -> Result<String> {
        // Free idle local polishing model before loading GPU ASR when VRAM is tight so neither
        // spills into slow Windows WDDM shared system memory. Never hold both locks at once.
        if let WarmAsrKey::CrispAsr { lib_path, .. } = &key {
            let needs_load = self
                .warm
                .lock()
                .await
                .as_ref()
                .is_none_or(|warm| warm.key != key);
            if needs_load {
                if let Some(dir) = lib_path.parent() {
                    if hardware::cuda_free_vram_bytes(dir)
                        .is_some_and(|free| free < ASR_GPU_HEADROOM_BYTES)
                    {
                        *self.warm_cleanup.lock().await = None;
                    }
                }
            }
        }
        let mut guard = Arc::clone(&self.warm).lock_owned().await;
        if guard.as_ref().is_none_or(|warm| warm.key != key) {
            *guard = None;
            let loaded_key = key.clone();
            let load_asset = Arc::clone(&asset_guard);
            let crisp_lib = Arc::clone(&self.crisp_lib);
            let accel_state = Arc::clone(&self.accel_state);
            let (out_guard, load_result) = tokio::task::spawn_blocking(move || {
                let _asset_guard = load_asset;
                match load_warm_asr(loaded_key, files, engine_kind, &crisp_lib, &accel_state) {
                    Ok(engine) => {
                        *guard = Some(engine);
                        (guard, Ok(()))
                    }
                    Err(error) => (guard, Err(error)),
                }
            })
            .await
            .map_err(internal)?;
            guard = out_guard;
            load_result?;
        }

        let accel_state = Arc::clone(&self.accel_state);
        let (_guard, result) = tokio::task::spawn_blocking(move || {
            let _asset_guard = asset_guard;
            let Some(warm) = guard.as_mut() else {
                return (guard, Err(internal("Warm voice engine missing")));
            };
            let res = match &mut warm.engine {
                WarmAsrEngine::Sherpa(engine) => engine.transcribe(&wav_bytes),
                WarmAsrEngine::CrispAsr(engine) => {
                    let samples = pcm.as_deref().unwrap_or(&[]);
                    let out = engine.transcribe(samples, language, &vocabulary);
                    if let Some(warning) = engine.fallback_warning() {
                        accel_state.lock().unwrap().asr_warning = Some(warning.to_owned());
                    }
                    out
                }
            };
            warm.last_used = Instant::now();
            (guard, res)
        })
        .await
        .map_err(internal)?;
        result
    }

    async fn run_local_cleanup(
        &self,
        asset_guard: Arc<tokio::sync::OwnedRwLockReadGuard<()>>,
        key: WarmCleanupKey,
        prompt: String,
        framed_input: String,
        original_chars: usize,
    ) -> Result<String> {
        // Free idle GPU ASR before loading the local polishing model when VRAM is tight so
        // Qwen3-4B stays inside real GPU VRAM rather than spilling into shared RAM.
        let needs_load = self
            .warm_cleanup
            .lock()
            .await
            .as_ref()
            .is_none_or(|warm| warm.key != key);
        if needs_load {
            if let Some(dir) = key.lib_path.parent() {
                if hardware::cuda_free_vram_bytes(dir)
                    .is_some_and(|free| free < CLEANUP_GPU_HEADROOM_BYTES)
                {
                    *self.warm.lock().await = None;
                }
            }
        }
        let mut guard = Arc::clone(&self.warm_cleanup).lock_owned().await;
        if guard.as_ref().is_none_or(|warm| warm.key != key) {
            *guard = None;
            let loaded_key = key.clone();
            let load_asset = Arc::clone(&asset_guard);
            let crisp_lib = Arc::clone(&self.crisp_lib);
            let accel_state = Arc::clone(&self.accel_state);
            let (out_guard, load_result) = tokio::task::spawn_blocking(move || {
                let _asset_guard = load_asset;
                match load_warm_cleanup(loaded_key, &crisp_lib, &accel_state) {
                    Ok(warm) => {
                        *guard = Some(warm);
                        (guard, Ok(()))
                    }
                    Err(error) => (guard, Err(error)),
                }
            })
            .await
            .map_err(internal)?;
            guard = out_guard;
            load_result?;
        }

        let max_tokens = (original_chars as i32 * 3 / 2 + 96).clamp(128, 768);
        let (_guard, result) = tokio::task::spawn_blocking(move || {
            let _asset_guard = asset_guard;
            let Some(warm) = guard.as_mut() else {
                return (guard, Err(internal("Warm voice cleanup engine missing")));
            };
            let res = warm.engine.polish(&prompt, &framed_input, max_tokens);
            warm.last_used = Instant::now();
            (guard, res)
        })
        .await
        .map_err(internal)?;
        result
    }
}

fn acquire_crisp_lib(
    slot: &Mutex<Option<Arc<crispasr::CrispLibrary>>>,
    lib_path: &Path,
) -> Result<Arc<crispasr::CrispLibrary>> {
    let mut guard = slot.lock().unwrap();
    if let Some(existing) = guard.as_ref() {
        if existing.path() == lib_path {
            return Ok(Arc::clone(existing));
        }
    }
    let loaded = crispasr::CrispLibrary::load(lib_path)?;
    *guard = Some(Arc::clone(&loaded));
    Ok(loaded)
}

fn load_warm_asr(
    key: WarmAsrKey,
    files: ModelFiles,
    engine_kind: EngineKind,
    crisp_lib: &Mutex<Option<Arc<crispasr::CrispLibrary>>>,
    accel_state: &Mutex<AccelReport>,
) -> Result<WarmAsr> {
    let engine = match &key {
        WarmAsrKey::Sherpa {
            lib_path,
            punct_model,
            vad_model,
            language,
            hotwords,
            threads,
            ..
        } => {
            let loaded = native::NativeEngine::load(
                lib_path,
                &files,
                punct_model.as_deref(),
                vad_model.as_deref(),
                *language,
                hotwords,
                *threads,
            )?;
            {
                let mut report = accel_state.lock().unwrap();
                report.asr_backend = Some(hardware::Accelerator::Cpu);
                report.asr_warning = loaded.vad_warning().map(str::to_owned);
            }
            WarmAsrEngine::Sherpa(loaded)
        }
        WarmAsrKey::CrispAsr {
            lib_path,
            model_label,
            model_path,
            vad_model,
            threads,
        } => {
            let lib = acquire_crisp_lib(crisp_lib, lib_path)?;
            let expected = expected_accelerator_for(engine_kind);
            let loaded = crispasr::CrispAsrEngine::load(
                lib,
                model_label,
                model_path,
                vad_model.as_deref(),
                expected,
                *threads,
            )?;
            {
                let mut report = accel_state.lock().unwrap();
                report.asr_backend = Some(loaded.active_backend());
                report.asr_warning = loaded.fallback_warning().map(str::to_owned);
            }
            WarmAsrEngine::CrispAsr(loaded)
        }
    };
    Ok(WarmAsr {
        key,
        engine,
        last_used: Instant::now(),
    })
}

fn load_warm_cleanup(
    key: WarmCleanupKey,
    crisp_lib: &Mutex<Option<Arc<crispasr::CrispLibrary>>>,
    accel_state: &Mutex<AccelReport>,
) -> Result<WarmCleanup> {
    let lib = acquire_crisp_lib(crisp_lib, &key.lib_path)?;
    let expected = expected_accelerator_for(EngineKind::CrispAsr);
    let engine = crispasr::CrispChatEngine::load(lib, &key.model_path, expected, key.threads)?;
    {
        let mut report = accel_state.lock().unwrap();
        report.cleanup_backend = Some(engine.active_backend());
        report.cleanup_warning = engine.fallback_warning().map(str::to_owned);
    }
    Ok(WarmCleanup {
        key,
        engine,
        last_used: Instant::now(),
    })
}

fn warm_cleanup_key(root: &Path, settings: &VoiceSettings) -> Option<WarmCleanupKey> {
    if postprocess::CleanupMode::resolve(settings) == postprocess::CleanupMode::Off
        || postprocess::CleanupProvider::resolve(settings) != postprocess::CleanupProvider::Local
    {
        return None;
    }
    let lib_path = crispasr::find_library(&runtime_dir(root, EngineKind::CrispAsr))?;
    let model_path = find_cleanup_model(root)?;
    Some(WarmCleanupKey {
        lib_path,
        model_path,
        threads: default_threads(),
    })
}

fn prune_unused_runtimes(root: &Path) -> Result<()> {
    let any_sherpa = MODELS
        .iter()
        .any(|m| m.engine == EngineKind::SherpaOnnx && m.dir(root).is_dir());
    let any_crisp = MODELS
        .iter()
        .any(|m| m.engine == EngineKind::CrispAsr && m.dir(root).is_dir())
        || find_cleanup_model(root).is_some();

    if !any_sherpa {
        remove_dir(&runtime_dir(root, EngineKind::SherpaOnnx)).map_err(internal)?;
        let _ = fs::remove_file(vad_dir(root).join("silero_vad.onnx"));
    }
    if !any_crisp {
        remove_dir(&runtime_dir(root, EngineKind::CrispAsr)).map_err(internal)?;
        let _ = fs::remove_file(vad_dir(root).join("ggml-silero-v6.2.0.bin"));
    }
    if !any_sherpa && !any_crisp {
        remove_dir(&vad_dir(root)).map_err(internal)?;
    }
    Ok(())
}

pub(crate) fn cleanup_stale_temp(root: &Path, min_age: Option<Duration>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !name.starts_with(".tmp") {
            continue;
        }
        if let Some(min_age) = min_age {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let Ok(modified) = meta.modified() else {
                continue;
            };
            if now.duration_since(modified).unwrap_or_default() < min_age {
                continue;
            }
        }
        let path = entry.path();
        if path.is_dir() {
            let _ = fs::remove_dir_all(path);
        } else {
            let _ = fs::remove_file(path);
        }
    }
}

impl ModelFiles {
    fn paths(&self) -> Vec<PathBuf> {
        match self {
            Self::SenseVoice { model, tokens } => vec![model.clone(), tokens.clone()],
            Self::Qwen3Asr {
                frontend,
                encoder,
                decoder,
                tokenizer,
            } => vec![
                frontend.clone(),
                encoder.clone(),
                decoder.clone(),
                tokenizer.clone(),
            ],
            Self::FunAsrNano {
                encoder_adaptor,
                llm,
                embedding,
                tokenizer,
            } => vec![
                encoder_adaptor.clone(),
                llm.clone(),
                embedding.clone(),
                tokenizer.clone(),
            ],
            Self::Qwen3Asr17B { model } => vec![model.clone()],
        }
    }
}

fn default_threads() -> i32 {
    std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 4) as i32)
        .unwrap_or(2)
}

fn warm_asr_key(
    root: &Path,
    settings: &VoiceSettings,
    language: Option<&'static str>,
    context_terms: &[String],
) -> Option<(WarmAsrKey, ModelFiles, EngineKind)> {
    let model = active_preset(settings);
    let dir = model.dir(root);
    let files = find_model(&dir, model.kind)?;
    let key = match model.engine {
        EngineKind::SherpaOnnx => {
            let runtime = find_sherpa_runtime(root)?;
            let lib_path = native::find_c_api_lib(&runtime)?;
            let punct_model = matches!(files, ModelFiles::SenseVoice { .. })
                .then(|| find_punctuation_model(&dir))
                .flatten();
            WarmAsrKey::Sherpa {
                lib_path,
                model_id: model.id,
                files: files.paths(),
                punct_model,
                vad_model: find_vad_model(root, EngineKind::SherpaOnnx),
                language,
                hotwords: model_hotwords(&files, settings, context_terms),
                threads: default_threads(),
            }
        }
        EngineKind::CrispAsr => {
            let lib_path = crispasr::find_library(&runtime_dir(root, EngineKind::CrispAsr))?;
            let model_path = match &files {
                ModelFiles::Qwen3Asr17B { model } => model.clone(),
                _ => return None,
            };
            WarmAsrKey::CrispAsr {
                lib_path,
                model_label: model.name,
                model_path,
                vad_model: find_vad_model(root, EngineKind::CrispAsr),
                threads: default_threads(),
            }
        }
    };
    Some((key, files, model.engine))
}

pub(crate) fn validate_settings(previous: &VoiceSettings, voice: &VoiceSettings) -> Result<()> {
    if voice.model_id != previous.model_id {
        model_preset(voice.model_id.as_deref())?;
    }
    if let Some(language) = voice.language.as_deref() {
        if normalize_language(Some(language)).is_none() {
            return Err(bad_request(format!(
                "Unsupported voice language: {language}"
            )));
        }
    }
    if let Some(mode) = voice.cleanup_mode.as_deref() {
        if !mode.trim().is_empty() {
            postprocess::CleanupMode::parse(mode)?;
        }
    }
    if let Some(provider) = voice.cleanup_provider.as_deref() {
        if !provider.trim().is_empty() {
            postprocess::CleanupProvider::parse(provider)?;
        }
    }
    if voice.terms != previous.terms && voice.terms.len() > MAX_TERMS {
        return Err(bad_request(format!(
            "Voice terms are limited to {MAX_TERMS} lines"
        )));
    }
    validate_url("transcription", &voice.endpoint_url)?;
    validate_url("cleanup", &voice.cleanup_url)
}

fn validate_url(name: &str, value: &Option<String>) -> Result<()> {
    let Some(raw) = postprocess::non_empty(value) else {
        return Ok(());
    };
    let url = reqwest::Url::parse(&raw)
        .map_err(|error| bad_request(format!("Invalid voice {name} URL: {error}")))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(bad_request(format!(
            "Voice {name} URL must use http or https"
        )));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(bad_request(format!(
            "Voice {name} URL must not contain embedded credentials"
        )));
    }
    Ok(())
}

/// Whether a settings change can affect the loaded recognition engine.
pub(crate) fn engine_changed(previous: &VoiceSettings, current: &VoiceSettings) -> bool {
    previous.model_id != current.model_id
        || previous.language != current.language
        || previous.terms != current.terms
        || previous.developer_terms != current.developer_terms
        || previous.endpoint_url != current.endpoint_url
}

fn normalize_language(language: Option<&str>) -> Option<&'static str> {
    match language.map(str::trim) {
        Some("zh") => Some("zh"),
        Some("en") => Some("en"),
        Some("ja") => Some("ja"),
        Some("ko") => Some("ko"),
        Some("yue") => Some("yue"),
        _ => None,
    }
}

fn validate_wav(bytes: &[u8]) -> Result<()> {
    if bytes.len() > MAX_AUDIO_BYTES {
        return Err(bad_request("Audio clip exceeds the 16 MB limit"));
    }
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(bad_request("Audio must be a 16 kHz mono PCM WAV recording"));
    }
    Ok(())
}

fn assets_busy() -> AgentError {
    AgentError::new(ErrorCode::Busy, "Local voice files are in use")
}

fn remove_dir(dir: &Path) -> io::Result<()> {
    match fs::remove_dir_all(dir) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn check_subdir(root: &Path, relative: &Path) -> Result<()> {
    match root.join(relative).canonicalize() {
        Ok(actual) if actual != root.canonicalize().map_err(internal)?.join(relative) => Err(
            internal("Lunee voice subdirectory redirects outside its location"),
        ),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(internal(error)),
    }
}

fn executable(name: &str) -> String {
    format!("{name}{}", std::env::consts::EXE_SUFFIX)
}

pub(super) fn find_named(files: &[PathBuf], target: &str) -> Option<PathBuf> {
    files
        .iter()
        .find(|path| {
            path.file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case(target))
        })
        .cloned()
}

pub(super) fn files_in(dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        for entry in fs::read_dir(current).into_iter().flatten().flatten() {
            if let Ok(kind) = entry.file_type() {
                if kind.is_dir() {
                    stack.push(entry.path());
                } else if kind.is_file() || (kind.is_symlink() && entry.path().is_file()) {
                    files.push(entry.path());
                }
            }
        }
    }
    files.sort_unstable();
    files
}

fn dir_size(dir: &Path) -> u64 {
    crate::locations::dir_size(dir)
}

#[cfg(test)]
mod tests;
