class AiTurnMeter < Formula
  desc "Wick — Unified local daemon, menu bar & MCP meter for Antigravity, Codex, Claude, Cursor, CodeBuddy, Devin, OpenCode, Gemini CLI, and Cline"
  homepage "https://github.com/shadow-qw/wick"
  url "https://github.com/shadow-qw/wick/releases/download/v0.3.2/ai-turn-meter-0.3.2.tar.gz"
  sha256 "974e95e20d54995df9b028b3958c6ee25f75e5b5838b190ae28765fe742d33a0"

  depends_on :macos
  depends_on "node"

  def install
    libexec.install "package.json", "README.md", "CHANGELOG.md", "packages", "scripts", "examples", "dist"

    (bin/"ai-turn-meter").write <<~SH
      #!/bin/bash
      export AI_TURN_METER_NODE_BIN="#{Formula["node"].opt_bin}/node"
      export AI_TURN_METER_STABLE_ROOT="#{opt_libexec}"
      export AI_TURN_METER_MANAGED_BY="homebrew"
      exec "#{Formula["node"].opt_bin}/node" "#{libexec}/packages/daemon/bin/cli.mjs" "$@"
    SH
    chmod 0755, bin/"ai-turn-meter"
    bin.install_symlink bin/"ai-turn-meter" => "wick"
  end

  def caveats
    <<~EOS
      Finish user-level setup once (registers LaunchAgent, Cursor hooks, and VSIX):
        ai-turn-meter install

      After `brew upgrade ai-turn-meter`, re-run `ai-turn-meter install` to reload
      the LaunchAgent daemon and upgrade the VSIX extension:
        ai-turn-meter install

      Verify installation and CDP status (`wick` is installed as a CLI alias):
        wick doctor
        wick status

      Clean up LaunchAgent, VSIX, and Cursor hooks before uninstalling:
        ai-turn-meter uninstall
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/wick --version")
    assert_match version.to_s, shell_output("#{bin}/ai-turn-meter --version")
    assert_match "RemoteForward 47831", shell_output("#{bin}/ai-turn-meter ssh-info example.com")
  end
end
