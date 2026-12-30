use std::collections::BTreeMap;

use super::download::{is_skippable_runtime_dev_file, resolve_tar_file_symlink, unpack_tar};
use super::transcribe::{arg_kv, parse_punctuation_output, parse_sherpa_lines, transcription_args};
use super::*;
use postprocess::*;

fn asset_file(root: &Path, name: &str) -> PathBuf {
    let path = root.join(name.split('/').collect::<PathBuf>());
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, "test data").unwrap();
    path
}

#[test]
fn voice_presets_select_and_validate_model_ids() {
    assert_eq!(model_preset(None).unwrap().id, "sense-voice");
    for (id, bytes) in [
        ("qwen3-asr-1.7b", 2_506_723_200),
        ("qwen3-asr", 878_702_423),
        ("funasr-nano", 841_730_611),
        ("sense-voice", 227_720_639),
    ] {
        let settings = VoiceSettings {
            model_id: Some(id.into()),
            ..Default::default()
        };
        assert!(validate_settings(&VoiceSettings::default(), &settings).is_ok());
        let preset = active_preset(&settings);
        assert_eq!(preset.id, id);
        assert_eq!(preset.download_bytes(), bytes);
        for asset in std::iter::once(&preset.asr).chain(preset.companion.as_ref()) {
            assert_eq!(asset.sha256.len(), 64);
            assert!(asset.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
    }
    for asset in [&SILERO_VAD_ONNX, &SILERO_VAD_GGML, &CLEANUP_LOCAL_MODEL] {
        assert_eq!(asset.sha256.len(), 64);
        assert!(asset.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()));
    }
    let settings = VoiceSettings {
        model_id: Some("../model".into()),
        ..Default::default()
    };
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_err());
}

#[test]
fn discovers_model_assets_and_constructs_native_arguments() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    let sense = model_preset(Some("sense-voice")).unwrap().dir(root);
    let punctuation = asset_file(&sense, "punct/archive/model.int8.onnx");
    let tokens = asset_file(&sense, "archive/tokens.txt");
    assert!(find_model(&sense, ModelKind::SenseVoice).is_none());
    let model = asset_file(&sense, "archive/model.int8.onnx");
    let mut settings = VoiceSettings {
        terms: vec![
            "Lunee".into(),
            "first = lunee".into(),
            "third = invalid,split".into(),
            "  Kiro  ".into(),
            String::new(),
        ],
        ..Default::default()
    };
    let sense_args = transcription_args(
        &find_model(&sense, ModelKind::SenseVoice).unwrap(),
        &settings,
        &[],
        None,
    );
    assert_eq!(
        sense_args,
        [
            arg_kv("--sense-voice-model=", &model),
            arg_kv("--tokens=", &tokens),
            "--sense-voice-use-itn=true".into(),
            "--sense-voice-language=auto".into(),
        ]
    );
    assert_eq!(find_punctuation_model(&sense), Some(punctuation));

    let qwen = model_preset(Some("qwen3-asr")).unwrap().dir(root);
    let frontend = asset_file(&qwen, "archive/conv_frontend.onnx");
    asset_file(&qwen, "archive/encoder.onnx");
    let encoder = asset_file(&qwen, "archive/encoder.int8.onnx");
    let decoder = asset_file(&qwen, "archive/decoder.q4.onnx");
    assert!(find_model(&qwen, ModelKind::Qwen3Asr06B).is_none());
    let tokenizer = asset_file(&qwen, "archive/tokenizer/tokenizer.json");
    let qwen_defaults = DEVELOPER_HOTWORDS
        .iter()
        .filter(|word| !["Kiro", "Lunee"].contains(word))
        .copied()
        .collect::<Vec<_>>()
        .join(",");
    settings.developer_terms = false;
    assert_eq!(
        transcription_args(
            &find_model(&qwen, ModelKind::Qwen3Asr06B).unwrap(),
            &settings,
            &[],
            None
        )
        .last(),
        Some(&"--qwen3-asr-hotwords=Lunee,Kiro".into())
    );
    settings.developer_terms = true;
    let qwen_args = transcription_args(
        &find_model(&qwen, ModelKind::Qwen3Asr06B).unwrap(),
        &settings,
        &[],
        Some("zh"),
    );
    assert_eq!(
        qwen_args,
        [
            arg_kv("--qwen3-asr-conv-frontend=", &frontend),
            arg_kv("--qwen3-asr-encoder=", &encoder),
            arg_kv("--qwen3-asr-decoder=", &decoder),
            arg_kv("--qwen3-asr-tokenizer=", tokenizer.parent().unwrap()),
            "--qwen3-asr-max-new-tokens=512".into(),
            "--qwen3-asr-max-total-len=1024".into(),
            format!("--qwen3-asr-hotwords=Lunee,Kiro,{qwen_defaults}").into(),
        ]
    );

    let funasr = model_preset(Some("funasr-nano")).unwrap().dir(root);
    let adaptor = asset_file(&funasr, "archive/encoder_adaptor.int8.onnx");
    let llm = asset_file(&funasr, "archive/llm.int8.onnx");
    let embedding = asset_file(&funasr, "archive/embedding.onnx");
    let vocab = asset_file(&funasr, "archive/Qwen3/vocab.json");
    let files = find_model(&funasr, ModelKind::FunAsrNano).unwrap();
    assert_eq!(
        transcription_args(&files, &settings, &[], Some("en")),
        [
            arg_kv("--funasr-nano-encoder-adaptor=", &adaptor),
            arg_kv("--funasr-nano-llm=", &llm),
            arg_kv("--funasr-nano-embedding=", &embedding),
            arg_kv("--funasr-nano-tokenizer=", vocab.parent().unwrap()),
            "--funasr-nano-itn=true".into(),
            "--funasr-nano-max-new-tokens=512".into(),
            "--funasr-nano-language=en".into(),
            "--funasr-nano-hotwords=Lunee,Kiro".into(),
        ]
    );
    assert_eq!(
        transcription_args(&files, &VoiceSettings::default(), &[], None).len(),
        6
    );

    let q17 = model_preset(Some("qwen3-asr-1.7b")).unwrap().dir(root);
    assert!(find_model(&q17, ModelKind::Qwen3Asr17B).is_none());
    asset_file(&q17, "qwen3-asr-1.7b-q8_0.gguf");
    assert!(find_model(&q17, ModelKind::Qwen3Asr17B).is_some());
}

#[test]
fn preserves_legacy_trailing_backslashes_and_escaped_equals_in_terms() {
    assert_eq!(
        split_term_line(r"folder\=directory"),
        Some(("folder\\".into(), "directory".into()))
    );
    assert_eq!(
        split_term_line(r"a\=b\=c = x\=y"),
        Some(("a=b=c".into(), r"x\=y".into()))
    );
    assert_eq!(split_term_line(r"folder\"), None);
    assert_eq!(
        split_term_line(r"folder\="),
        Some(("folder\\".into(), String::new()))
    );
    let mut settings = VoiceSettings {
        replacements: BTreeMap::from([
            (r"folder\".into(), "directory".into()),
            (r"a=b".into(), "x=y".into()),
            (r"a\=b".into(), "c".into()),
            ("a==b".into(), "d".into()),
        ]),
        ..Default::default()
    };
    fold_legacy_terms(&mut settings);
    let parsed = Terms::parse(&settings.terms);
    assert_eq!(
        parsed.replacements,
        BTreeMap::from([
            (r"folder\".into(), "directory".into()),
            ("a=b".into(), "x=y".into()),
            (r"a\=b".into(), "c".into()),
            ("a==b".into(), "d".into()),
        ])
    );
}

#[test]
fn terms_parse_words_and_replacements_and_fold_the_legacy_map() {
    let lines = vec![
        "Tailscale".to_owned(),
        "千兆 Scale = Tailscale".into(),
        " clog = Claude ".into(),
        "drop me =".into(),
        "= ignored".into(),
    ];
    let terms = Terms::parse(&lines);
    assert_eq!(terms.words, ["Tailscale", "Tailscale", "Claude", "ignored"]);
    assert_eq!(
        terms.replacements,
        BTreeMap::from([
            ("clog".into(), "Claude".into()),
            ("drop me".into(), String::new()),
            ("千兆 Scale".into(), "Tailscale".into()),
        ])
    );

    let mut voice: VoiceSettings = serde_json::from_value(serde_json::json!({
        "terms": ["Kiro", "C:\\\\foo = bar"],
        "replacements": { "维尔": "Lunee", "a = b": "c = d" },
    }))
    .unwrap();
    assert!(voice.developer_terms);
    fold_legacy_terms(&mut voice);
    assert!(voice.replacements.is_empty());
    assert!(serde_json::to_value(&voice)
        .unwrap()
        .get("replacements")
        .is_none());
    let migrated = Terms::parse(&voice.terms);
    assert_eq!(
        migrated.replacements.get("维尔").map(String::as_str),
        Some("Lunee")
    );
    assert_eq!(
        migrated.replacements.get("a = b").map(String::as_str),
        Some("c = d")
    );
    assert_eq!(
        migrated.replacements.get("C:\\\\foo").map(String::as_str),
        Some("bar")
    );
}

#[test]
fn removes_only_standalone_fillers() {
    for (input, expected) in [
        ("嗯……我想想，先把这个改了吧。", "我想想，先把这个改了吧。"),
        ("好，嗯，就这样", "好，就这样"),
        ("好嗯，走吧", "好，走吧"),
        ("嗯嗯。", ""),
        ("呃 那个文件删掉", "那个文件删掉"),
        (
            "Um, I think, uh, we should ship it",
            "I think, we should ship it",
        ),
        ("so um we wait", "so we wait"),
        ("Hmm.", ""),
    ] {
        assert_eq!(remove_fillers(input), expected, "{input}");
    }
    for unchanged in [
        "那个文件",
        "额度用完了",
        "好啊",
        "umbrella",
        "uh-huh",
        "Rum",
        "唔该",
        "Make the gap 5 mm wide.",
        "Use mm, not inches.",
        "间距改成 8 mm，边距 10 mm。",
    ] {
        assert_eq!(remove_fillers(unchanged), unchanged);
    }
}

#[test]
fn cleanup_prompt_lists_spellings_and_appends_instructions() {
    let mut settings = VoiceSettings {
        terms: vec!["Lunee".into(), "clog = Claude".into()],
        developer_terms: false,
        cleanup_instructions: Some("  Use simplified Chinese.  ".into()),
        ..Default::default()
    };
    let terms = Terms::parse(&settings.terms);
    let prompt = cleanup_prompt(
        &settings,
        &terms,
        &["Tailclip".into()],
        CleanupMode::Clean,
        "check tailclip config",
    );
    assert!(prompt.contains("Current workspace/agent context terms: Tailclip"));
    assert!(!prompt.contains("hesitation"));
    settings.remove_fillers = true;
    assert!(
        cleanup_prompt(&settings, &terms, &[], CleanupMode::Clean, "check config")
            .contains("\nRemove hesitation sounds such as um, uh, 嗯 and 呃.\nSpell these terms")
    );
    settings.remove_fillers = false;
    assert!(prompt.ends_with(
        "Spell these terms exactly like this: Tailclip, Lunee, Claude\n\nUse simplified Chinese."
    ));

    let polish = cleanup_prompt(&settings, &terms, &[], CleanupMode::Polish, "check config");
    assert!(polish.contains("NEVER drop, soften, or invert negations"));

    let polish_zh = cleanup_prompt(
        &settings,
        &terms,
        &["Lunee".into()],
        CleanupMode::Polish,
        "帮我检查一下 Lunee 代码，不要发版",
    );
    assert!(polish_zh.contains("也严禁把中文翻译成英文"));
    assert!(polish_zh.contains("绝不翻译成中文"));
    assert!(polish_zh.contains("严禁改变人称视角"));
    assert!(polish_zh.contains("当前项目与代理上下文词汇：Lunee"));

    assert_eq!(
        validate_cleanup_output(
            "嗯，用 P N P M 装依赖",
            "<think>ok</think>\n用 pnpm 装依赖",
            CleanupMode::Clean
        ),
        Ok("用 pnpm 装依赖")
    );
    assert!(validate_cleanup_output("fix the bug", "", CleanupMode::Clean).is_err());
    assert!(validate_cleanup_output(
            "帮我看看这个报错是什么意思",
            "这个报错的意思是：你的依赖版本冲突了，需要把 lock 文件删掉，然后重新安装一遍所有依赖，再运行测试确认问题已经解决。",
            CleanupMode::Clean
        )
        .is_err());
}

#[tokio::test]
async fn cleanup_sends_the_transcript_to_the_local_model_and_reapplies_replacements() {
    use axum::{routing::post, Json, Router};
    let seen = Arc::new(Mutex::new(None::<serde_json::Value>));
    let captured = Arc::clone(&seen);
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<serde_json::Value>| {
            let captured = Arc::clone(&captured);
            async move {
                *captured.lock().unwrap() = Some(body);
                Json(serde_json::json!({
                    "choices": [{ "message": { "content": "用 clog 改一下 README" } }]
                }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });

    let dir = tempfile::tempdir().unwrap();
    let voice_root = dir.path().to_path_buf();
    let manager = VoiceManager::default();
    let mut settings = VoiceSettings {
        terms: vec!["clog = Claude".into()],
        ..Default::default()
    };
    let unchanged = manager
        .cleanup(
            || Ok(voice_root.clone()),
            &settings,
            VoiceCleanupParams {
                text: "原文".into(),
                context_terms: None,
                mode: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(unchanged.text, "原文");
    assert!(!unchanged.changed);

    settings.cleanup_url = Some(format!("http://{address}/v1/chat/completions"));
    settings.cleanup_model = Some("qwen3:4b".into());
    let result = manager
        .cleanup(
            || Ok(voice_root.clone()),
            &settings,
            VoiceCleanupParams {
                text: "嗯用 clog 改一下 read me".into(),
                context_terms: Some(vec!["Confidential-Client-Project".into()]),
                mode: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(result.text, "用 Claude 改一下 README");
    assert!(result.changed);
    let body = seen.lock().unwrap().take().unwrap();
    assert_eq!(body["model"], "qwen3:4b");
    assert_eq!(body["temperature"], 0);
    assert_eq!(
        body["messages"][1]["content"],
        "<transcript>\n嗯用 clog 改一下 read me\n</transcript>"
    );
    let sys_prompt = body["messages"][0]["content"].as_str().unwrap();
    assert!(
        !sys_prompt.contains("Confidential-Client-Project"),
        "External cleanup endpoint must NEVER receive implicit workspace context terms"
    );
    assert!(sys_prompt.contains("请严格按如下拼写这些术语：Claude"));

    settings.cleanup_url = Some(format!("http://{address}/missing"));
    let error = manager
        .cleanup(
            || Ok(voice_root.clone()),
            &settings,
            VoiceCleanupParams {
                text: "原文".into(),
                context_terms: None,
                mode: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::AgentUnavailable);
    assert!(error.message.contains("HTTP 404"), "{}", error.message);
}

#[test]
fn joins_spelled_out_capitals_only() {
    assert_eq!(join_spelled_letters("用P N P M装一下"), "用PNPM装一下");
    assert_eq!(
        join_spelled_letters("检查一下T L S的H T T P S证书"),
        "检查一下TLS的HTTPS证书"
    );
    assert_eq!(join_spelled_letters("A B testing"), "AB testing");
    for unchanged in [
        "Plan A",
        "I am here",
        "Run A, then B",
        "use X Ray",
        "pnpm",
        "I/O",
    ] {
        assert_eq!(join_spelled_letters(unchanged), unchanged);
    }
}

#[test]
fn only_reads_the_punctuation_result_line() {
    let entry = |direction, text: &str| RawEntry {
        ts: 0,
        direction,
        text: text.into(),
    };
    let mut log: Vec<_> = [
        "OfflinePunctuationConfig(model=ct-transformer)",
        "Elapsed seconds: 0.567 s",
        "Input text: 你好 Lunee",
        "Output text: ",
    ]
    .into_iter()
    .map(|line| entry(RawDirection::Stderr, line))
    .collect();
    assert_eq!(parse_punctuation_output(&log), None);
    log.push(entry(RawDirection::Received, "你好，Lunee。"));
    assert_eq!(
        parse_punctuation_output(&log).as_deref(),
        Some("你好，Lunee。")
    );
    log.push(entry(RawDirection::Received, "unexpected extra output"));
    assert_eq!(parse_punctuation_output(&log), None);
}

#[tokio::test]
async fn reports_and_removes_models_independently_of_legacy_assets() {
    let root = tempfile::tempdir().unwrap();
    let voice = root.path().join("voice");
    let manager = VoiceManager::default();
    let settings = VoiceSettings::default();
    asset_file(&voice, "model/old/model.int8.onnx");
    asset_file(&voice, "model/old/tokens.txt");
    let binary = asset_file(
        &voice.join("runtime/bin"),
        &executable("sherpa-onnx-offline"),
    );
    let status = manager.status(&voice, &settings);
    assert_eq!(status.active_model_id, "sense-voice");
    assert!(!status.installed);
    assert!(!status.ready);
    assert_eq!(
        status.download_bytes,
        model_preset(Some("sense-voice")).unwrap().download_bytes() + SILERO_VAD_ONNX.bytes
    );
    assert_eq!(status.models.iter().filter(|model| model.active).count(), 1);

    let sense = model_preset(Some("sense-voice")).unwrap().dir(&voice);
    asset_file(&sense, "model.int8.onnx");
    asset_file(&sense, "tokens.txt");
    asset_file(&sense, "punct/model.onnx");
    let qwen = model_preset(Some("qwen3-asr")).unwrap().dir(&voice);
    for name in [
        "conv_frontend.onnx",
        "encoder.onnx",
        "decoder.onnx",
        "tokenizer/tokenizer.json",
    ] {
        asset_file(&qwen, name);
    }
    let status = manager.status(&voice, &settings);
    assert!(status.installed && status.ready);
    let qwen_info = status.models.iter().find(|m| m.id == "qwen3-asr").unwrap();
    assert!(qwen_info.installed && qwen_info.native_punctuation);
    assert!(qwen_info.installed_bytes > 0);
    let status = manager
        .uninstall(|| Ok(voice.clone()), &settings, Some("sense-voice"))
        .await
        .unwrap();
    assert!(!status.installed);
    let qwen_info = status.models.iter().find(|m| m.id == "qwen3-asr").unwrap();
    assert!(qwen_info.installed && binary.exists());
    manager
        .uninstall(|| Ok(voice.clone()), &settings, Some("qwen3-asr"))
        .await
        .unwrap();
    assert!(!binary.exists());
    assert!(voice.join("model").exists());
    manager
        .uninstall(|| Ok(voice.clone()), &settings, None)
        .await
        .unwrap();
    assert!(!voice.exists());
}

#[test]
fn validates_wav_and_strips_sensevoice_tags() {
    assert!(validate_wav(b"not a wav").is_err());
    let mut wav = vec![0u8; 44];
    wav[0..4].copy_from_slice(b"RIFF");
    wav[8..12].copy_from_slice(b"WAVE");
    assert!(validate_wav(&wav).is_ok());
    assert_eq!(
        strip_sensevoice_tags("<|zh|><|NEUTRAL|><|Speech|>你好 Lunee 世界"),
        "你好 Lunee 世界"
    );
}

#[test]
fn applies_deterministic_replacements_without_corrupting_words() {
    let rules = BTreeMap::from([
        ("claude code".into(), "Claude Code".into()),
        ("ai".into(), "AI".into()),
        ("维尔".into(), "Lunee".into()),
    ]);
    assert_eq!(
        apply_replacements("在维尔里用 claude code 改 main 里的 ai 配置", &rules),
        "在Lunee里用 Claude Code 改 main 里的 AI 配置"
    );
}

#[test]
fn replacements_leave_text_that_is_already_written_right() {
    let rules = BTreeMap::from([
        ("claude".into(), "Claude Code".into()),
        ("维尔".into(), "维尔里".into()),
        ("hub".into(), "GitHub hub".into()),
        ("um".into(), String::new()),
    ]);
    for (heard, written) in [
        ("ask claude, not Claude", "ask Claude Code, not Claude Code"),
        (
            "claude code or Claude Code or claude",
            "Claude Code or Claude Code or Claude Code",
        ),
        ("用维尔打开维尔里", "用维尔里打开维尔里"),
        ("the hub on github hub", "the GitHub hub on GitHub hub"),
        ("ask um claude", "ask  Claude Code"),
    ] {
        let once = apply_replacements(heard, &rules);
        assert_eq!(once, written);
        assert_eq!(apply_replacements(&once, &rules), written);
    }
}

#[test]
fn parses_sherpa_json_from_either_stdout_or_stderr() {
    let lines = [
        "Loading model...",
        r#"{"lang":"<|zh|>","text":"<|zh|>测试语音输入"}"#,
    ];
    let text = parse_sherpa_lines(lines.into_iter());
    assert_eq!(strip_sensevoice_tags(&text), "测试语音输入");
}

#[test]
fn validates_voice_endpoint_url_and_cleanup_settings() {
    let mut settings = VoiceSettings::default();
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_ok());
    settings.endpoint_url = Some("http://127.0.0.1:8080/v1/audio/transcriptions".into());
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_ok());
    settings.endpoint_url = Some("http://user:pass@127.0.0.1:8080/v1/audio/transcriptions".into());
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_err());
    settings.endpoint_url = Some("file:///etc/passwd".into());
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_err());
    settings.endpoint_url = None;
    settings.cleanup_url = Some("http://user:pass@127.0.0.1:11434/v1/chat/completions".into());
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_err());
    settings.cleanup_url = Some("http://127.0.0.1:11434/v1/chat/completions".into());
    settings.language = Some("zh".into());
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_ok());
    settings.language = Some("klingon".into());
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_err());
    settings.language = None;
    settings.cleanup_mode = Some("polish".into());
    settings.cleanup_provider = Some("local".into());
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_ok());
    settings.cleanup_mode = Some("rewrite_everything".into());
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_err());
    settings.cleanup_mode = None;
    settings.cleanup_provider = Some("cloud".into());
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_err());
    settings.cleanup_provider = None;
    settings.terms = vec![String::new(); MAX_TERMS + 1];
    assert!(validate_settings(&VoiceSettings::default(), &settings).is_err());
    assert!(validate_settings(&settings.clone(), &settings).is_ok());
}

#[test]
fn cleans_stale_tmp_entries_inside_voice_root() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let tmp_dir = root.join(".tmpLeftover");
    fs::create_dir_all(&tmp_dir).unwrap();
    fs::write(tmp_dir.join("part"), b"123").unwrap();
    let tmp_file = root.join(".tmpFile");
    fs::write(&tmp_file, b"456").unwrap();
    let keep = root.join("models");
    fs::create_dir_all(&keep).unwrap();

    cleanup_stale_temp(root, Some(Duration::from_secs(1800)));
    assert!(tmp_dir.exists() && tmp_file.exists());

    cleanup_stale_temp(root, None);
    assert!(!tmp_dir.exists() && !tmp_file.exists());
    assert!(keep.exists());
}

#[test]
fn resolves_chained_tar_file_symlinks_and_rejects_escapes_and_dirs() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    asset_file(root, "pkg/lib/libcrispasr.0.8.60.dylib");
    fs::create_dir_all(root.join("pkg/lib")).unwrap();
    let links = std::collections::HashMap::from([
        (
            PathBuf::from("pkg/lib/libcrispasr.1.dylib"),
            PathBuf::from("libcrispasr.0.8.60.dylib"),
        ),
        (
            PathBuf::from("pkg/lib/libcrispasr.dylib"),
            PathBuf::from("libcrispasr.1.dylib"),
        ),
        (PathBuf::from("pkg/src"), PathBuf::from("lib")),
        (
            PathBuf::from("pkg/lib/escape.dylib"),
            PathBuf::from("../../../../etc/passwd"),
        ),
        (PathBuf::from("pkg/lib/cycle_a"), PathBuf::from("cycle_b")),
        (PathBuf::from("pkg/lib/cycle_b"), PathBuf::from("cycle_a")),
    ]);
    assert_eq!(
        resolve_tar_file_symlink(root, Path::new("pkg/lib/libcrispasr.dylib"), &links),
        Some(PathBuf::from("pkg/lib/libcrispasr.0.8.60.dylib"))
    );
    assert_eq!(
        resolve_tar_file_symlink(root, Path::new("pkg/src"), &links),
        None,
        "Directory symlinks must be skipped"
    );
    assert_eq!(
        resolve_tar_file_symlink(root, Path::new("pkg/lib/escape.dylib"), &links),
        None,
        "Escaping symlinks must be rejected"
    );
    assert_eq!(
        resolve_tar_file_symlink(root, Path::new("pkg/lib/cycle_a"), &links),
        None,
        "Cyclic symlinks must be rejected"
    );
    assert!(is_skippable_runtime_dev_file(Path::new(
        "libcrispasr/src/Release/crispasr-core.lib"
    )));
    assert!(is_skippable_runtime_dev_file(Path::new(
        "libcrispasr/include/crispasr.h"
    )));
    assert!(is_skippable_runtime_dev_file(Path::new(
        "libcrispasr/bin/whisper.dll"
    )));
    assert!(!is_skippable_runtime_dev_file(Path::new(
        "libcrispasr/bin/crispasr.dll"
    )));
}

#[test]
fn unpack_tar_filters_crispasr_dev_files_and_keeps_runtime_libs() {
    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("libcrispasr.tar.gz");
    {
        let file = File::create(&archive).unwrap();
        let enc = flate2::write::GzEncoder::new(file, flate2::Compression::fast());
        let mut builder = tar::Builder::new(enc);
        for (path, body) in [
            ("libcrispasr/bin/crispasr.dll", b"dll" as &[u8]),
            ("libcrispasr/bin/ggml.dll", b"ggml"),
            ("libcrispasr/bin/ggml-base.dll", b"base"),
            ("libcrispasr/bin/ggml-cpu.dll", b"cpu"),
            ("libcrispasr/bin/whisper.dll", b"unused"),
            ("libcrispasr/src/Release/crispasr-core.lib", b"staticlib"),
            ("libcrispasr/include/crispasr.h", b"header"),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, path, body).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap();
    }
    let dest = dir.path().join("out");
    fs::create_dir_all(&dest).unwrap();
    let file = File::open(&archive).unwrap();
    unpack_tar(flate2::read::GzDecoder::new(file), &dest, true).unwrap();
    assert!(dest.join("libcrispasr/bin/crispasr.dll").exists());
    assert!(dest.join("libcrispasr/bin/ggml.dll").exists());
    assert!(dest.join("libcrispasr/bin/ggml-base.dll").exists());
    assert!(dest.join("libcrispasr/bin/ggml-cpu.dll").exists());
    assert!(!dest.join("libcrispasr/bin/whisper.dll").exists());
    assert!(!dest
        .join("libcrispasr/src/Release/crispasr-core.lib")
        .exists());
    assert!(!dest.join("libcrispasr/include/crispasr.h").exists());
    #[cfg(target_os = "windows")]
    assert!(crispasr::find_library(&dest).is_some());
}

#[test]
fn sensevoice_warmup_key_ignores_context_and_qwen_matches_warmup_context() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // Fake sherpa runtime + C API lib
    asset_file(
        root,
        &format!("runtime/bin/{}", executable("sherpa-onnx-offline")),
    );
    #[cfg(target_os = "windows")]
    asset_file(root, "runtime/bin/sherpa-onnx-c-api.dll");
    #[cfg(target_os = "macos")]
    asset_file(root, "runtime/lib/libsherpa-onnx-c-api.dylib");
    #[cfg(all(unix, not(target_os = "macos")))]
    asset_file(root, "runtime/lib/libsherpa-onnx-c-api.so");

    let sense_dir = model_preset(Some("sense-voice")).unwrap().dir(root);
    asset_file(&sense_dir, "model.int8.onnx");
    asset_file(&sense_dir, "tokens.txt");
    asset_file(&sense_dir, "punct/model.onnx");
    let settings = VoiceSettings {
        model_id: Some("sense-voice".into()),
        ..Default::default()
    };
    let k_empty = warm_asr_key(root, &settings, None, &[]).unwrap().0;
    let k_ctx = warm_asr_key(root, &settings, None, &["Lunee".into(), "Codex".into()])
        .unwrap()
        .0;
    assert_eq!(
        k_empty, k_ctx,
        "SenseVoice warm key must not reload when context terms change"
    );

    let qwen_dir = model_preset(Some("qwen3-asr")).unwrap().dir(root);
    asset_file(&qwen_dir, "conv_frontend.onnx");
    asset_file(&qwen_dir, "encoder.int8.onnx");
    asset_file(&qwen_dir, "decoder.int8.onnx");
    asset_file(&qwen_dir, "tokenizer/tokenizer.json");
    let qwen_settings = VoiceSettings {
        model_id: Some("qwen3-asr".into()),
        ..Default::default()
    };
    let ctx = vec!["Lunee".into(), "Codex".into()];
    let k_warm = warm_asr_key(root, &qwen_settings, None, &ctx).unwrap().0;
    let k_transcribe = warm_asr_key(root, &qwen_settings, None, &ctx).unwrap().0;
    assert_eq!(k_warm, k_transcribe);
}

#[tokio::test]
async fn partial_install_and_missing_vad_are_visible_and_cleanable() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let manager = VoiceManager::default();

    // Simulate an existing SenseVoice install upgraded without silero_vad.onnx
    asset_file(
        root,
        &format!("runtime/bin/{}", executable("sherpa-onnx-offline")),
    );
    let sense_dir = model_preset(Some("sense-voice")).unwrap().dir(root);
    asset_file(&sense_dir, "model.int8.onnx");
    asset_file(&sense_dir, "tokens.txt");
    asset_file(&sense_dir, "punct/model.onnx");
    let settings = VoiceSettings::default();
    let st = manager.status(root, &settings);
    assert!(st.installed);
    assert!(!st.vad_installed);
    assert_eq!(st.download_bytes, SILERO_VAD_ONNX.bytes);

    // Simulate a partial Qwen3-ASR 1.7B download where the GGUF file exists with incomplete bytes
    let q17_dir = model_preset(Some("qwen3-asr-1.7b")).unwrap().dir(root);
    asset_file(&q17_dir, "qwen3-asr-1.7b-q8_0.gguf");
    let st2 = manager.status(root, &settings);
    let q17_info = st2
        .models
        .iter()
        .find(|m| m.id == "qwen3-asr-1.7b")
        .unwrap();
    assert!(!q17_info.installed);
    assert!(q17_info.installed_bytes > 0);
    // Uninstalling a partial model removes its leftover files cleanly
    manager
        .uninstall(|| Ok(root.to_path_buf()), &settings, Some("qwen3-asr-1.7b"))
        .await
        .unwrap();
    let st3 = manager.status(root, &settings);
    let q17_after = st3
        .models
        .iter()
        .find(|m| m.id == "qwen3-asr-1.7b")
        .unwrap();
    assert_eq!(q17_after.installed_bytes, 0);
}

#[tokio::test]
#[ignore = "uses locally installed sherpa-onnx runtime and voice models under ~/.lunee/voice"]
async fn warm_native_voice_engine_benchmarks_qwen3_and_funasr() {
    let voice_root = std::env::home_dir().unwrap().join(".lunee/voice");
    let manager = VoiceManager::default();
    for model_id in ["qwen3-asr", "funasr-nano"] {
        let wav_path = files_in(&voice_root.join("models").join(model_id))
            .into_iter()
            .find(|path| {
                path.extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"))
            })
            .expect("sample wav");
        let wav_b64 =
            base64::engine::general_purpose::STANDARD.encode(fs::read(&wav_path).unwrap());
        let settings = VoiceSettings {
            model_id: Some(model_id.into()),
            ..Default::default()
        };
        let cold = manager
            .transcribe(
                || Ok(voice_root.clone()),
                &settings,
                VoiceTranscribeParams {
                    audio_base64: wav_b64.clone(),
                    language: None,
                    context_terms: None,
                },
            )
            .await
            .unwrap();
        let warm = manager
            .transcribe(
                || Ok(voice_root.clone()),
                &settings,
                VoiceTranscribeParams {
                    audio_base64: wav_b64,
                    language: None,
                    context_terms: None,
                },
            )
            .await
            .unwrap();
        assert!(
            !warm.text.trim().is_empty(),
            "{model_id} produced empty output"
        );
        eprintln!(
            "{model_id}: cold={}ms, warm={}ms, text={:?}",
            cold.duration_ms, warm.duration_ms, warm.text
        );
        assert!(
            warm.duration_ms < cold.duration_ms,
            "{model_id}: expected warm ({}) < cold ({})",
            warm.duration_ms,
            cold.duration_ms
        );
    }
    manager.unload().await;
}

#[tokio::test]
#[ignore = "installs from blank LUNEE_VOICE_TEST_ROOT and runs real GPU Qwen3-ASR 1.7B Q8_0 + Silero VAD + Qwen3-4B local polishing"]
async fn real_gpu_asr_and_local_polish_roundtrip() {
    let voice_root =
        PathBuf::from(std::env::var("LUNEE_VOICE_TEST_ROOT").expect("set LUNEE_VOICE_TEST_ROOT"));
    let wav_path =
        PathBuf::from(std::env::var("LUNEE_VOICE_TEST_WAV").expect("set LUNEE_VOICE_TEST_WAV"));
    let manager = VoiceManager::default();
    let settings = VoiceSettings {
        model_id: Some("qwen3-asr-1.7b".into()),
        developer_terms: true,
        remove_fillers: true,
        cleanup_mode: Some("clean".into()),
        cleanup_provider: Some("local".into()),
        ..Default::default()
    };

    // Optional: verify real downloaded Windows CPU tarball extraction & library discovery.
    if let Ok(win_cpu_tar) = std::env::var("LUNEE_TEST_WIN_CPU_TAR") {
        let cpu_tmp = tempfile::tempdir().unwrap();
        let tar_file = File::open(Path::new(&win_cpu_tar)).unwrap();
        unpack_tar(flate2::read::GzDecoder::new(tar_file), cpu_tmp.path(), true).unwrap();
        let lib = crispasr::find_library(cpu_tmp.path())
            .expect("Windows CPU tarball must yield crispasr.dll");
        let loaded =
            crispasr::CrispLibrary::load(&lib).expect("Windows CPU crispasr.dll must load cleanly");
        drop(loaded);
        let extracted_bytes = dir_size(cpu_tmp.path());
        eprintln!(
            "Verified real Windows CPU tarball extraction: {} ({} bytes total)",
            lib.display(),
            extracted_bytes
        );
        assert!(
            extracted_bytes < 50_000_000,
            "Dev .lib/.h/whisper.dll files should have been skipped (got {extracted_bytes} bytes)"
        );
    }

    let mut status = manager.status(&voice_root, &settings);
    if !status.installed {
        eprintln!(
            "Installing qwen3-asr-1.7b (Q8_0) from scratch into {} (estimated {} bytes)...",
            voice_root.display(),
            status.download_bytes
        );
        status = manager
            .install(
                || Ok(voice_root.clone()),
                &settings,
                Some("qwen3-asr-1.7b"),
                |_| (),
            )
            .await
            .expect("from-scratch install of qwen3-asr-1.7b must succeed");
    }
    assert!(status.installed, "qwen3-asr-1.7b should be installed");
    assert!(status.vad_installed, "Silero VAD should be installed");
    assert!(
        !status.accelerator_verified,
        "accelerator should be Detected (unverified) before first GPU load"
    );
    if !status.cleanup_installed {
        eprintln!(
            "Installing local cleanup Qwen3-4B (remaining {} bytes, reusing runtime)...",
            status.cleanup_download_bytes
        );
        assert!(
            status.cleanup_download_bytes < 2_600_000_000,
            "cleanup install should reuse already-installed CrispASR runtime"
        );
        status = manager
            .install(
                || Ok(voice_root.clone()),
                &settings,
                Some(CLEANUP_MODEL_ID),
                |_| (),
            )
            .await
            .expect("from-scratch install of local cleanup model must succeed");
    }
    assert!(
        status.cleanup_installed,
        "local cleanup should be installed"
    );
    eprintln!(
        "VoiceStatus after install: accel={} ({}) verified={} vad={} warning={:?}",
        status.accelerator,
        status.accelerator_label,
        status.accelerator_verified,
        status.vad_installed,
        status.accelerator_warning
    );

    // 1. Pure silence must be blocked by Silero VAD with zero hallucination.
    let mut silence_wav = Vec::new();
    let silence_samples = vec![0i16; 16_000 * 2];
    let data_bytes = (silence_samples.len() * 2) as u32;
    silence_wav.extend_from_slice(b"RIFF");
    silence_wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    silence_wav.extend_from_slice(b"WAVEfmt ");
    silence_wav.extend_from_slice(&16u32.to_le_bytes());
    silence_wav.extend_from_slice(&1u16.to_le_bytes());
    silence_wav.extend_from_slice(&1u16.to_le_bytes());
    silence_wav.extend_from_slice(&16_000u32.to_le_bytes());
    silence_wav.extend_from_slice(&32_000u32.to_le_bytes());
    silence_wav.extend_from_slice(&2u16.to_le_bytes());
    silence_wav.extend_from_slice(&16u16.to_le_bytes());
    silence_wav.extend_from_slice(b"data");
    silence_wav.extend_from_slice(&data_bytes.to_le_bytes());
    for sample in silence_samples {
        silence_wav.extend_from_slice(&sample.to_le_bytes());
    }
    let silent_out = manager
        .transcribe(
            || Ok(voice_root.clone()),
            &settings,
            VoiceTranscribeParams {
                audio_base64: base64::engine::general_purpose::STANDARD.encode(&silence_wav),
                language: None,
                context_terms: Some(vec!["Lunee".into(), "GitHub".into()]),
            },
        )
        .await
        .unwrap();
    assert!(
        silent_out.text.trim().is_empty(),
        "Silero VAD should drop pure silence, got {:?}",
        silent_out.text
    );
    eprintln!(
        "Silence VAD check: {}ms -> {:?}",
        silent_out.duration_ms, silent_out.text
    );

    // 2. Real spoken WAV through Qwen3-ASR 1.7B Q8_0 GPU, including leading-silence tests
    // (0ms, 500ms, 1500ms) to prove centisecond VAD cropping never clips the start of speech.
    let speech_wav = fs::read(&wav_path).unwrap();
    let (_, base_pcm) = hardware::decode_wav_pcm16_f32(&speech_wav).unwrap();
    let build_wav = |samples: &[f32]| -> Vec<u8> {
        let mut wav = Vec::with_capacity(44 + samples.len() * 2);
        let data_bytes = (samples.len() * 2) as u32;
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&16_000u32.to_le_bytes());
        wav.extend_from_slice(&32_000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_bytes.to_le_bytes());
        for &s in samples {
            let v = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
            wav.extend_from_slice(&v.to_le_bytes());
        }
        wav
    };
    for lead_ms in [0usize, 500, 1500] {
        let mut padded = vec![0.0f32; 16 * lead_ms];
        padded.extend_from_slice(&base_pcm);
        padded.extend(std::iter::repeat_n(0.0f32, 16_000)); // 1s trailing silence
        let b64 = base64::engine::general_purpose::STANDARD.encode(build_wav(&padded));
        let asr_res = manager
            .transcribe(
                || Ok(voice_root.clone()),
                &settings,
                VoiceTranscribeParams {
                    audio_base64: b64,
                    language: None,
                    context_terms: Some(vec!["Lunee".into(), "GitHub".into(), "Rust".into()]),
                },
            )
            .await
            .unwrap();
        let after_asr = manager.status(&voice_root, &settings);
        eprintln!(
                "Qwen3-ASR 1.7B Q8_0 GPU (lead={lead_ms}ms): {}ms | accel={} (verified={}) | warning={:?} | text={:?}",
                asr_res.duration_ms,
                after_asr.accelerator_label,
                after_asr.accelerator_verified,
                after_asr.accelerator_warning,
                asr_res.text
            );
        assert!(
            after_asr.accelerator_verified,
            "Expected verified GPU backend after loading Qwen3-ASR 1.7B"
        );
        assert!(
            asr_res.text.contains("请帮我") || asr_res.text.contains("检查"),
            "Leading speech was clipped with lead_ms={lead_ms}: {:?}",
            asr_res.text
        );
        assert!(
            asr_res.text.contains("不要修改") && asr_res.text.contains("不要发版"),
            "Prohibitions missing with lead_ms={lead_ms}: {:?}",
            asr_res.text
        );
    }

    // 3. Local Qwen3-4B polishing via CrispASR GPU in both `clean` and `polish` modes.
    let messy = "嗯就是那个，帮我检查一下 github 上 lunee 仓库的 v0.7.0 版本的 rust 代码，三十秒不对改成二十五秒超时，然后先不要修改配置文件，也不要发版";
    for mode in ["clean", "polish"] {
        let started = Instant::now();
        let polished = manager
            .cleanup(
                || Ok(voice_root.clone()),
                &settings,
                VoiceCleanupParams {
                    text: messy.into(),
                    context_terms: Some(vec!["Lunee".into(), "Codex".into()]),
                    mode: Some(mode.into()),
                },
            )
            .await
            .unwrap();
        eprintln!(
            "Local Qwen3-4B ({mode}): {}ms | changed={} | fallback={:?} | out={:?}",
            started.elapsed().as_millis(),
            polished.changed,
            polished.fallback_reason,
            polished.text
        );
        assert!(
            polished.fallback_reason.is_none(),
            "mode {mode} unexpectedly triggered fallback: {:?}",
            polished.fallback_reason
        );
        assert!(
            polished.text.contains("不要") || polished.text.contains("别"),
            "mode {mode} dropped prohibition: {:?}",
            polished.text
        );
    }

    manager.unload().await;
}

#[tokio::test]
#[ignore = "replays local voice-eval sample JSON+WAV pairs from LUNEE_VOICE_AB_SAMPLES against LUNEE_VOICE_TEST_ROOT"]
async fn replay_local_voice_eval_samples() {
    let voice_root =
        PathBuf::from(std::env::var("LUNEE_VOICE_TEST_ROOT").expect("set LUNEE_VOICE_TEST_ROOT"));
    let samples_dir =
        PathBuf::from(std::env::var("LUNEE_VOICE_AB_SAMPLES").expect("set LUNEE_VOICE_AB_SAMPLES"));
    let mut entries: Vec<(u64, serde_json::Value)> = fs::read_dir(&samples_dir)
        .unwrap()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|e| {
            let val: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(e.path()).ok()?).ok()?;
            let num = val["number"].as_u64().unwrap_or(0);
            Some((num, val))
        })
        .collect();
    entries.sort_by_key(|(num, _)| *num);
    assert!(!entries.is_empty(), "no sample JSON files found");

    let manager = VoiceManager::default();
    let settings = VoiceSettings {
        model_id: Some("qwen3-asr-1.7b".into()),
        developer_terms: true,
        remove_fillers: false,
        cleanup_mode: Some("clean".into()),
        cleanup_provider: Some("local".into()),
        ..Default::default()
    };

    let mut fallbacks = 0usize;
    for (num, sample) in &entries {
        let category = sample["category"].as_str().unwrap_or("");
        let reference = sample["ref"].as_str().unwrap_or("");
        let old_raw = sample["raw"].as_str().unwrap_or("");
        let old_clean = sample["clean"].as_str().unwrap_or("");
        let old_polish = sample["polish"].as_str().unwrap_or("");
        let ctx: Vec<String> = sample["context"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let wav_file = sample["audio"][0]["file"].as_str().unwrap();
        let wav_bytes = fs::read(samples_dir.join(wav_file)).unwrap();
        let b64 = base64::engine::general_purpose::STANDARD.encode(&wav_bytes);

        let asr = manager
            .transcribe(
                || Ok(voice_root.clone()),
                &settings,
                VoiceTranscribeParams {
                    audio_base64: b64,
                    language: None,
                    context_terms: Some(ctx.clone()),
                },
            )
            .await
            .unwrap();

        let t_clean = Instant::now();
        let clean = manager
            .cleanup(
                || Ok(voice_root.clone()),
                &settings,
                VoiceCleanupParams {
                    text: asr.text.clone(),
                    context_terms: Some(ctx.clone()),
                    mode: Some("clean".into()),
                },
            )
            .await
            .unwrap();
        let clean_ms = t_clean.elapsed().as_millis();

        let t_polish = Instant::now();
        let polish = manager
            .cleanup(
                || Ok(voice_root.clone()),
                &settings,
                VoiceCleanupParams {
                    text: asr.text.clone(),
                    context_terms: Some(ctx.clone()),
                    mode: Some("polish".into()),
                },
            )
            .await
            .unwrap();
        let polish_ms = t_polish.elapsed().as_millis();

        if clean.fallback_reason.is_some() || polish.fallback_reason.is_some() {
            fallbacks += 1;
        }
        eprintln!("=== #{num:02} [{category}] ===");
        eprintln!("  REF       : {reference}");
        eprintln!("  OLD raw   : {old_raw}");
        eprintln!("  NEW raw   : {} ({} ms)", asr.text, asr.duration_ms);
        eprintln!("  OLD clean : {old_clean}");
        eprintln!(
            "  NEW clean : {} ({clean_ms} ms, fb={:?})",
            clean.text, clean.fallback_reason
        );
        eprintln!("  OLD polish: {old_polish}");
        eprintln!(
            "  NEW polish: {} ({polish_ms} ms, fb={:?})",
            polish.text, polish.fallback_reason
        );
    }
    manager.unload().await;
    eprintln!(
        "\nSummary: replayed {} samples, fallbacks={fallbacks}",
        entries.len()
    );
}
