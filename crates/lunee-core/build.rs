use std::{env, fs, io, io::Write, path::Path};

use flate2::{write::GzEncoder, Compression};

const MIN_GZIP_BYTES: u64 = 1024;

fn is_compressible(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "js" | "mjs" | "css" | "html" | "svg" | "json" | "wasm" | "txt" | "map" | "xml"
    )
}

fn main() -> io::Result<()> {
    let manifest = env::var_os("CARGO_MANIFEST_DIR").unwrap();
    let dist = Path::new(&manifest).join("../../apps/web/dist");
    println!("cargo:rerun-if-changed={}", dist.display());
    let output = env::var_os("OUT_DIR").unwrap();
    let output = Path::new(&output);
    let mut assets = String::from("static EMBEDDED: &[(&str, &[u8], bool)] = &[\n");
    if dist.join("index.html").is_file() {
        collect(&dist, &dist, &output.join("web"), &mut assets)?;
    }
    assets.push_str("];\n");
    fs::write(output.join("assets.rs"), assets)
}

fn collect(root: &Path, dir: &Path, output: &Path, assets: &mut String) -> io::Result<()> {
    let mut entries = fs::read_dir(dir)?.collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(fs::DirEntry::file_name);
    for entry in entries {
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_dir() {
            collect(root, &path, output, assets)?;
        } else if kind.is_file() {
            let relative = path.strip_prefix(root).unwrap();
            let url = relative.to_string_lossy().replace('\\', "/");
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
            let size = entry.metadata()?.len();
            let snapshot = output.join(relative);
            fs::create_dir_all(snapshot.parent().unwrap())?;
            let raw = fs::read(&path)?;
            let mut use_gzip = false;
            let bytes = if size >= MIN_GZIP_BYTES && is_compressible(ext) {
                let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
                encoder.write_all(&raw)?;
                let compressed = encoder.finish()?;
                if compressed.len() < raw.len() {
                    use_gzip = true;
                    compressed
                } else {
                    raw
                }
            } else {
                raw
            };
            fs::write(&snapshot, bytes)?;
            assets.push_str(&format!(
                "({url:?}, include_bytes!({snapshot:?}), {use_gzip}),\n"
            ));
        }
    }
    Ok(())
}
