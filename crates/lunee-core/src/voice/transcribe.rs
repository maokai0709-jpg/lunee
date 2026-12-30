use super::*;

pub(super) async fn transcribe_endpoint(
    endpoint: &str,
    model: Option<&str>,
    language: Option<&str>,
    wav_bytes: Vec<u8>,
) -> Result<String> {
    let client = reqwest::Client::builder()
        .timeout(TRANSCRIBE_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(internal)?;
    let part = reqwest::multipart::Part::bytes(wav_bytes)
        .file_name("audio.wav")
        .mime_str("audio/wav")
        .map_err(internal)?;
    let mut form = reqwest::multipart::Form::new().part("file", part).text(
        "model",
        model
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("whisper-1")
            .to_owned(),
    );
    if let Some(language) = language {
        form = form.text("language", language.to_owned());
    }
    let response = client
        .post(endpoint)
        .multipart(form)
        .send()
        .await
        .map_err(|error| {
            AgentError::new(
                ErrorCode::AgentUnavailable,
                format!("Voice endpoint request failed: {error}"),
            )
        })?;
    let status = response.status();
    let body = response.text().await.map_err(internal)?;
    if !status.is_success() {
        return Err(AgentError::new(
            ErrorCode::AgentUnavailable,
            format!("Voice endpoint returned HTTP {status}: {}", body.trim()),
        ));
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&body) {
        if let Some(text) = value["text"].as_str() {
            return Ok(text.to_owned());
        }
    }
    Ok(body)
}

pub(super) async fn transcribe_local_cli(
    root: &Path,
    runtime: &Runtime,
    files: &ModelFiles,
    settings: &VoiceSettings,
    context_terms: &[String],
    language: Option<&str>,
    wav_bytes: &[u8],
) -> Result<String> {
    let mut wav = tempfile::Builder::new()
        .prefix("clip-")
        .suffix(".wav")
        .tempfile_in(root)
        .map_err(internal)?;
    wav.as_file_mut().write_all(wav_bytes).map_err(internal)?;
    wav.as_file().flush().map_err(internal)?;
    let wav_path = wav.path().to_path_buf();

    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 4))
        .unwrap_or(2);
    let mut spec = engine_spec(&runtime.binary, runtime);
    spec.args = transcription_args(files, settings, context_terms, language);
    spec.args.push(format!("--num-threads={threads}").into());
    spec.args.push(wav_path.as_os_str().to_os_string());
    let log = run_engine(spec).await?;
    Ok(parse_sherpa_output(&log))
}

pub(super) fn transcription_args(
    files: &ModelFiles,
    settings: &VoiceSettings,
    context_terms: &[String],
    language: Option<&str>,
) -> Vec<OsString> {
    let (mut args, hotwords_flag) = match files {
        ModelFiles::SenseVoice { model, tokens } => (
            vec![
                arg_kv("--sense-voice-model=", model),
                arg_kv("--tokens=", tokens),
                "--sense-voice-use-itn=true".into(),
                format!("--sense-voice-language={}", language.unwrap_or("auto")).into(),
            ],
            None,
        ),
        ModelFiles::Qwen3Asr {
            frontend,
            encoder,
            decoder,
            tokenizer,
        } => (
            vec![
                arg_kv("--qwen3-asr-conv-frontend=", frontend),
                arg_kv("--qwen3-asr-encoder=", encoder),
                arg_kv("--qwen3-asr-decoder=", decoder),
                arg_kv("--qwen3-asr-tokenizer=", tokenizer),
                "--qwen3-asr-max-new-tokens=512".into(),
                "--qwen3-asr-max-total-len=1024".into(),
            ],
            Some("--qwen3-asr-hotwords"),
        ),
        ModelFiles::FunAsrNano {
            encoder_adaptor,
            llm,
            embedding,
            tokenizer,
        } => {
            let mut args = vec![
                arg_kv("--funasr-nano-encoder-adaptor=", encoder_adaptor),
                arg_kv("--funasr-nano-llm=", llm),
                arg_kv("--funasr-nano-embedding=", embedding),
                arg_kv("--funasr-nano-tokenizer=", tokenizer),
                "--funasr-nano-itn=true".into(),
                "--funasr-nano-max-new-tokens=512".into(),
            ];
            if let Some(language) = language {
                args.push(format!("--funasr-nano-language={language}").into());
            }
            (args, Some("--funasr-nano-hotwords"))
        }
        ModelFiles::Qwen3Asr17B { .. } => (Vec::new(), None),
    };
    if let Some(flag) = hotwords_flag {
        let words = model_hotwords(files, settings, context_terms);
        if !words.is_empty() {
            args.push(format!("{flag}={words}").into());
        }
    }
    args
}

pub(super) fn model_hotwords(
    files: &ModelFiles,
    settings: &VoiceSettings,
    context_terms: &[String],
) -> String {
    if matches!(files, ModelFiles::SenseVoice { .. }) {
        return String::new();
    }
    let include_defaults = matches!(files, ModelFiles::Qwen3Asr { .. });
    postprocess::build_vocabulary(settings, context_terms, include_defaults, 48, None).join(",")
}

pub(super) async fn request_cleanup(
    url: &str,
    settings: &VoiceSettings,
    prompt: &str,
    text: &str,
) -> Result<String> {
    let mut body = serde_json::json!({
        "messages": [
            { "role": "system", "content": prompt },
            { "role": "user", "content": text },
        ],
        "temperature": 0,
        "stream": false,
    });
    if let Some(model) = postprocess::non_empty(&settings.cleanup_model) {
        body["model"] = model.into();
    }
    let failed = |detail: String| {
        AgentError::new(
            ErrorCode::AgentUnavailable,
            format!("Cleanup model {detail}"),
        )
    };
    let response = reqwest::Client::builder()
        .timeout(CLEANUP_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(internal)?
        .post(url)
        .json(&body)
        .send()
        .await
        .map_err(|error| failed(format!("request failed: {error}")))?;
    let status = response.status();
    let body = response.text().await.map_err(internal)?;
    if !status.is_success() {
        return Err(failed(format!("returned HTTP {status}: {}", body.trim())));
    }
    serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|value| {
            value["choices"][0]["message"]["content"]
                .as_str()
                .map(str::to_owned)
        })
        .ok_or_else(|| failed("returned no message".into()))
}

pub(super) async fn punctuate(_root: &Path, runtime: &Runtime, dir: &Path, text: String) -> String {
    if text.is_empty() || text.contains(['。', '！', '？', '.', '!', '?', ',', '，']) {
        return text;
    }
    let Some(model) = find_punctuation_model(dir) else {
        return text;
    };
    let binary = runtime
        .binary
        .with_file_name(executable("sherpa-onnx-offline-punctuation"));
    if !binary.is_file() {
        return text;
    }
    #[cfg(windows)]
    let utf8_copy = if !text.is_ascii() || !model.as_os_str().is_ascii() {
        match windows::utf8_punctuation(_root, &binary) {
            Ok(copy) => Some(copy),
            Err(_) => return text,
        }
    } else {
        None
    };
    #[cfg(windows)]
    let binary = utf8_copy.as_ref().map_or(&binary, |(_, path)| path);
    #[cfg(not(windows))]
    let binary = &binary;
    let mut spec = engine_spec(binary, runtime);
    spec.args = vec![
        "--print-args=false".into(),
        arg_kv("--ct-transformer=", &model),
        "--".into(),
        text.as_str().into(),
    ];
    if let Ok(log) = run_engine(spec).await {
        if let Some(punctuated) = parse_punctuation_output(&log.snapshot()) {
            return punctuated;
        }
    }
    text
}

pub(super) fn parse_punctuation_output(entries: &[RawEntry]) -> Option<String> {
    let mut lines = entries
        .iter()
        .filter(|entry| entry.direction == RawDirection::Received)
        .map(|entry| entry.text.trim())
        .filter(|line| !line.is_empty());
    let text = lines.next()?;
    (lines.next().is_none() && !text.contains('\u{fffd}')).then(|| text.to_owned())
}

pub(super) fn engine_spec(binary: &Path, runtime: &Runtime) -> SpawnSpec {
    let mut spec = SpawnSpec::new(binary);
    spec.cwd = binary.parent().map(Path::to_path_buf);
    inject_library_env(&mut spec, &runtime.lib_dirs);
    spec
}

pub(super) async fn run_engine(spec: SpawnSpec) -> Result<Arc<WireLog>> {
    let log = Arc::new(WireLog::new(256 * 1024));
    let (process, mut stdout) = Process::spawn(spec, Arc::clone(&log)).map_err(|error| {
        AgentError::new(
            ErrorCode::AgentUnavailable,
            format!("Could not start voice engine: {error}"),
        )
    })?;
    let drain = tokio::spawn(async move { while stdout.recv().await.is_some() {} });
    let waited = tokio::time::timeout(TRANSCRIBE_TIMEOUT, process.wait()).await;
    let status = match waited {
        Ok(result) => result.map_err(internal)?,
        Err(_) => {
            let _ = process.kill().await;
            let _ = drain.await;
            return Err(AgentError::new(
                ErrorCode::AgentUnavailable,
                "Voice transcription timed out",
            ));
        }
    };
    let _ = drain.await;
    let detail = process.exit_detail().await;
    if !status.success() {
        return Err(AgentError::new(
            ErrorCode::Internal,
            format!("Voice engine exited{detail}"),
        ));
    }
    Ok(log)
}

pub(super) fn arg_kv(prefix: &str, path: &Path) -> OsString {
    let mut value = OsString::from(prefix);
    value.push(path.as_os_str());
    value
}

pub(super) fn inject_library_env(spec: &mut SpawnSpec, dirs: &[PathBuf]) {
    if dirs.is_empty() {
        return;
    }
    #[cfg(target_os = "windows")]
    let key = "PATH";
    #[cfg(target_os = "macos")]
    let key = "DYLD_LIBRARY_PATH";
    #[cfg(all(unix, not(target_os = "macos")))]
    let key = "LD_LIBRARY_PATH";

    let mut entries = dirs.to_vec();
    if let Some(existing) = std::env::var_os(key) {
        entries.extend(std::env::split_paths(&existing));
    }
    if let Ok(joined) = std::env::join_paths(entries) {
        spec.env.insert(OsString::from(key), joined);
    }
}

pub(super) fn parse_sherpa_output(log: &WireLog) -> String {
    let entries = log.snapshot();
    let lines = entries
        .iter()
        .filter(|entry| {
            matches!(
                entry.direction,
                RawDirection::Received | RawDirection::Stderr
            )
        })
        .map(|entry| entry.text.as_str());
    parse_sherpa_lines(lines)
}

pub(super) fn parse_sherpa_lines<'a>(lines: impl DoubleEndedIterator<Item = &'a str>) -> String {
    for line in lines.rev() {
        let line = line.trim();
        if let Some(start) = line.find('{') {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&line[start..]) {
                if let Some(text) = value["text"].as_str() {
                    return text.to_owned();
                }
            }
        }
    }
    String::new()
}

pub(super) fn strip_sensevoice_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("<|") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 2..].find("|>") {
            rest = &rest[start + 2 + end + 2..];
        } else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out.trim().to_owned()
}
