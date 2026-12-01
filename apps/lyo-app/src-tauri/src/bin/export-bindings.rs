use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use specta_typescript::Typescript;
use tauri_specta::Builder;

fn output_path() -> Result<PathBuf, String> {
    let mut args = env::args().skip(1);
    let mut output = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    output.push("../../../packages/bindings/src/generated/bindings.ts");
    while let Some(arg) = args.next() {
        if arg == "--out" {
            let value = args
                .next()
                .ok_or_else(|| "--out requires a path".to_owned())?;
            output = PathBuf::from(value);
        } else {
            return Err(format!("unknown argument: {arg}"));
        }
    }
    Ok(output)
}

fn export(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temporary = path.with_extension("ts.tmp");
    let builder = Builder::<tauri::Wry>::new().commands(lyo_app_lib::typed_commands());
    builder
        .export(Typescript::default(), &temporary)
        .map_err(|error| error.to_string())?;
    let body = fs::read_to_string(&temporary).map_err(|error| error.to_string())?;
    let content = if body.starts_with("// GENERATED FILE") {
        body
    } else {
        format!("// GENERATED FILE — DO NOT EDIT\n{body}")
    };
    fs::write(path, content).map_err(|error| error.to_string())?;
    fs::remove_file(temporary).map_err(|error| error.to_string())
}

fn main() {
    let result = output_path().and_then(|path| export(&path));
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
