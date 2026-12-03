//! End-to-end checks of the `console` binary's surface.

use assert_cmd::Command;
use predicates::prelude::*;

fn console() -> Command {
    let mut cmd = Command::cargo_bin("console").unwrap();
    // Isolate from the developer's real config and environment.
    cmd.env_remove("CONSOLE_CONFIG").env_remove("RUST_LOG");
    cmd
}

#[test]
fn help_lists_core_roles() {
    console()
        .arg("--help")
        .assert()
        .success()
        .stdout(predicate::str::contains("orchestrator"))
        .stdout(predicate::str::contains("executor"))
        .stdout(predicate::str::contains("acp"));
}

#[test]
fn config_show_prints_effective_toml() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("config.toml");
    std::fs::write(&file, "[agent]\neffort = \"high\"\n").unwrap();
    console()
        .args(["config", "show", "--config"])
        .arg(&file)
        .env("CONSOLE_AGENT__INLINE_MAX_TOOL_CALLS", "5")
        .assert()
        .success()
        .stdout(predicate::str::contains("effort = \"high\""))
        .stdout(predicate::str::contains("inline_max_tool_calls = 5"))
        .stdout(predicate::str::contains("model = \"claude-opus-5-5\""));
}

#[test]
fn invalid_config_fails_with_the_bad_key() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("config.toml");
    std::fs::write(&file, "[agent]\nmodle = \"typo\"\n").unwrap();
    console()
        .args(["config", "show", "--config"])
        .arg(&file)
        .assert()
        .failure()
        .stderr(predicate::str::contains("modle"));
}

#[test]
fn config_path_honours_env() {
    console()
        .args(["config", "path"])
        .env("CONSOLE_CONFIG", "/tmp/elsewhere.toml")
        .assert()
        .success()
        .stdout("/tmp/elsewhere.toml\n");
}

#[test]
fn services_refuse_to_start_without_a_private_claude_token_file() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = tempfile::tempdir().unwrap();
    let token = dir.path().join("claude-oauth-token");
    let file = dir.path().join("config.toml");
    std::fs::write(
        &file,
        format!(
            "data_dir = {:?}\nclaude_oauth_token_file = {:?}\n",
            dir.path().join("data"),
            token
        ),
    )
    .unwrap();
    for role in ["orchestrator", "executor"] {
        console()
            .arg("--config")
            .arg(&file)
            .arg(role)
            .timeout(std::time::Duration::from_secs(20))
            .assert()
            .failure()
            .stderr(predicate::str::contains("claude_oauth_token_file"));
    }
    std::fs::write(&token, "sekret-value").unwrap();
    std::fs::set_permissions(&token, std::fs::Permissions::from_mode(0o644)).unwrap();
    for role in ["orchestrator", "executor"] {
        console()
            .arg("--config")
            .arg(&file)
            .arg(role)
            .timeout(std::time::Duration::from_secs(20))
            .assert()
            .failure()
            .stderr(predicate::str::contains("chmod 600"))
            .stderr(predicate::str::contains("sekret-value").not());
    }
}
