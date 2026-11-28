// uVM interpreter command-line host. Project license not yet selected.
#[path = "../../platforms/common/headless.rs"]
mod headless;

fn main() {
    headless::file_main();
}
