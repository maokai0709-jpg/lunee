use super::*;

pub(super) fn sherpa_runtime_asset() -> Option<Asset> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some(Asset {
            name: "runtime",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-win-x64-shared-MT-Release-no-tts.tar.bz2",
            sha256: "e1536db1fcd1dde829f3cf26dfdbf60909aee6984983f6cd16b03b1352ac43fc",
            bytes: 30_850_705,
            archive: ArchiveKind::TarBz2,
        })
    }
    #[cfg(target_os = "macos")]
    {
        Some(Asset {
            name: "runtime",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-osx-universal2-shared-no-tts.tar.bz2",
            sha256: "9fa9f41b28b961a32ff538ae640dd54f7e92c3c2942d1a41728f36153e747ce5",
            bytes: 43_399_439,
            archive: ArchiveKind::TarBz2,
        })
    }
    #[cfg(all(target_os = "linux", target_env = "gnu", target_arch = "x86_64"))]
    {
        Some(Asset {
            name: "runtime",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-linux-x64-shared-no-tts.tar.bz2",
            sha256: "c16987540bc90cd10bab271023b2dcfb0864892b5af74cb1c9a9c7f1c4efe3af",
            bytes: 27_264_882,
            archive: ArchiveKind::TarBz2,
        })
    }
    #[cfg(all(target_os = "linux", target_env = "gnu", target_arch = "aarch64"))]
    {
        Some(Asset {
            name: "runtime",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-linux-aarch64-shared-cpu.tar.bz2",
            sha256: "c42748225180235bdd4ba10f8c4575b54beb8d5b26a5303bb3051026a0fe4e53",
            bytes: 29_516_176,
            archive: ArchiveKind::TarBz2,
        })
    }
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        target_os = "macos",
        all(target_os = "linux", target_env = "gnu", target_arch = "x86_64"),
        all(target_os = "linux", target_env = "gnu", target_arch = "aarch64"),
    )))]
    {
        None
    }
}

pub(super) fn crispasr_runtime_asset() -> Option<Asset> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        match hardware::detect_accelerator() {
            hardware::Accelerator::Cuda => Some(Asset {
                name: "runtime",
                url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/crispasr-windows-x86_64-cuda.zip",
                sha256: "e5f728c0238c8b89b798954d4ed14461f3f56d1ce13228c45c421477a6a1bd30",
                bytes: 839_104_829,
                archive: ArchiveKind::Zip,
            }),
            hardware::Accelerator::Vulkan => Some(Asset {
                name: "runtime",
                url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/crispasr-windows-x86_64-vulkan.zip",
                sha256: "2cc6efa693eb5bec9cc9bce2d46f4c9e88c6af8d851b571d1f2839358fccdb3d",
                bytes: 38_215_129,
                archive: ArchiveKind::Zip,
            }),
            _ => Some(Asset {
                name: "runtime",
                url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/libcrispasr-windows-x86_64.tar.gz",
                sha256: "735f0b4dbb1175989584f8b5674cf1023f23a226b3aaf6492d57d37053fe816f",
                bytes: 65_202_376,
                archive: ArchiveKind::TarGz,
            }),
        }
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some(Asset {
            name: "runtime",
            url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/libcrispasr-macos-arm64.tar.gz",
            sha256: "010ec952b8cc4c183222439d6220156a63c2f21747ead404573c69fc1b7106f9",
            bytes: 10_481_243,
            archive: ArchiveKind::TarGz,
        })
    }
    #[cfg(all(target_os = "linux", target_env = "gnu", target_arch = "x86_64"))]
    {
        if hardware::detect_accelerator() == hardware::Accelerator::Cuda
            && hardware::has_system_cuda12_runtime()
        {
            Some(Asset {
                name: "runtime",
                url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/libcrispasr-linux-x86_64-cuda.tar.gz",
                sha256: "5def752704baef1573e1d161b167b4e04251099b4875cf0a2f6995a16de8a57d",
                bytes: 248_058_679,
                archive: ArchiveKind::TarGz,
            })
        } else if hardware::has_vulkan() {
            Some(Asset {
                name: "runtime",
                url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/libcrispasr-linux-x86_64-vulkan.tar.gz",
                sha256: "b36f382992494d18e419ba84e6edf1af0928aac2d4f9913a3e34a6941d7d331b",
                bytes: 26_240_041,
                archive: ArchiveKind::TarGz,
            })
        } else {
            Some(Asset {
                name: "runtime",
                url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/libcrispasr-linux-x86_64.tar.gz",
                sha256: "b534a063084cff136da8d436054147076b4cc4b3d5444239ee6d13ba7172a1e1",
                bytes: 24_061_774,
                archive: ArchiveKind::TarGz,
            })
        }
    }
    #[cfg(all(target_os = "linux", target_env = "gnu", target_arch = "aarch64"))]
    {
        if hardware::detect_accelerator() == hardware::Accelerator::Cuda
            && hardware::has_system_cuda12_runtime()
        {
            Some(Asset {
                name: "runtime",
                url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/libcrispasr-linux-arm64-cuda.tar.gz",
                sha256: "d79721db2547705290b7a2da70283915a5e10c71ddc70168781096a09a8e0e18",
                bytes: 180_859_836,
                archive: ArchiveKind::TarGz,
            })
        } else {
            Some(Asset {
                name: "runtime",
                url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.60/libcrispasr-linux-arm64.tar.gz",
                sha256: "51a83c3e87bbcaafcb09b91833af1d24a8e638032a79e1a4019e3b60793401c1",
                bytes: 18_502_476,
                archive: ArchiveKind::TarGz,
            })
        }
    }
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "linux", target_env = "gnu", target_arch = "x86_64"),
        all(target_os = "linux", target_env = "gnu", target_arch = "aarch64"),
    )))]
    {
        None
    }
}

pub(super) fn find_sherpa_runtime(root: &Path) -> Option<Runtime> {
    let files = files_in(&runtime_dir(root, EngineKind::SherpaOnnx));
    let binary = find_named(&files, &executable("sherpa-onnx-offline"))?;
    let mut lib_dirs = Vec::new();
    if let Some(parent) = binary.parent() {
        lib_dirs.push(parent.to_path_buf());
        if let Some(grandparent) = parent.parent() {
            let lib = grandparent.join("lib");
            if lib.is_dir() {
                lib_dirs.push(lib);
            }
        }
    }
    Some(Runtime { binary, lib_dirs })
}

pub(super) fn find_model(dir: &Path, kind: ModelKind) -> Option<ModelFiles> {
    let mut files = files_in(dir);
    match kind {
        ModelKind::SenseVoice => {
            let punct = dir.join("punct");
            files.retain(|path| !path.starts_with(&punct));
            Some(ModelFiles::SenseVoice {
                model: find_named(&files, "model.int8.onnx")
                    .or_else(|| find_named(&files, "model.onnx"))?,
                tokens: find_named(&files, "tokens.txt")?,
            })
        }
        ModelKind::Qwen3Asr06B => Some(ModelFiles::Qwen3Asr {
            frontend: find_onnx(&files, "conv_frontend")?,
            encoder: find_onnx(&files, "encoder")?,
            decoder: find_onnx(&files, "decoder")?,
            tokenizer: find_tokenizer(&files)?,
        }),
        ModelKind::FunAsrNano => Some(ModelFiles::FunAsrNano {
            encoder_adaptor: find_onnx(&files, "encoder_adaptor")?,
            llm: find_onnx(&files, "llm")?,
            embedding: find_onnx(&files, "embedding")?,
            tokenizer: find_tokenizer(&files)?,
        }),
        ModelKind::Qwen3Asr17B => Some(ModelFiles::Qwen3Asr17B {
            model: find_named(&files, "qwen3-asr-1.7b-q8_0.gguf")?,
        }),
    }
}

pub(super) fn find_punctuation_model(dir: &Path) -> Option<PathBuf> {
    let files = files_in(&dir.join("punct"));
    find_onnx(&files, "model").or_else(|| find_onnx(&files, "ct-transformer"))
}

pub(super) fn find_onnx(files: &[PathBuf], prefix: &str) -> Option<PathBuf> {
    files
        .iter()
        .filter_map(|path| {
            let name = path.file_name()?.to_str()?;
            (name.starts_with(prefix) && name.ends_with(".onnx"))
                .then_some((!name.contains("int8"), path))
        })
        .min()
        .map(|(_, path)| path.clone())
}

pub(super) fn find_tokenizer(files: &[PathBuf]) -> Option<PathBuf> {
    let path = find_named(files, "tokenizer.json").or_else(|| find_named(files, "vocab.json"))?;
    path.parent().map(Path::to_path_buf)
}
