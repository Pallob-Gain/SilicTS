// uVM interpreter command-line host. Project license not yet selected.
#[path = "../../platforms/common/headless.rs"]
mod headless;
#[path = "../../platforms/common/native_libraries.rs"]
mod native_libraries;

fn main() {
    // `--native-registry PATH` loads host-built native libraries before the
    // package; generated AOT hosts link theirs statically instead.
    headless::file_main_with(|path| {
        let natives = native_libraries::load(path)?;
        Ok((natives.bindings, natives.loaded))
    });
}
