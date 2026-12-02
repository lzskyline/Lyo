use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use specta_typescript::Typescript;
use tauri_specta::{Builder, ErrorHandlingMode};

fn output_path() -> Result<PathBuf, String> {
    let mut args = env::args().skip(1);
    let mut output = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    output.push("../../../packages/bindings/src/generated/bindings.ts");
    while let Some(arg) = args.next() {
        if arg == "--out" {
            let value = args
                .next()
                .ok_or_else(|| String::from("--out requires a path"))?;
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
    let builder = Builder::<tauri::Wry>::new()
        .commands(lyo_app_lib::typed_commands())
        .error_handling(ErrorHandlingMode::Throw)
        .dangerously_cast_bigints_to_number();
    builder
        .export(Typescript::default(), &temporary)
        .map_err(|error| error.to_string())?;
    let body = fs::read_to_string(&temporary).map_err(|error| error.to_string())?;
    let (commands, types) = body
        .split_once("/* Types */")
        .ok_or_else(|| String::from("missing Specta type declarations"))?;
    let names = types
        .lines()
        .filter_map(|line| line.strip_prefix("export type ")?.split_whitespace().next())
        .collect::<Vec<_>>()
        .join(", ");
    let header = "// GENERATED FILE — DO NOT EDIT\n";
    let imports =
        format!("import type {{ {names} }} from \"./types\";\nexport type * from \"./types\";\n");
    fs::write(path, format!("{header}{commands}{imports}")).map_err(|error| format!("{error}"))?;
    fs::write(
        path.with_file_name("types.ts"),
        format!("{header}/* Types */{types}"),
    )
    .map_err(|error| format!("{error}"))?;
    fs::remove_file(temporary).map_err(|error| error.to_string())
}

fn main() {
    let result = output_path().and_then(|path| export(&path));
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
