{pkgs, ...}: {
  # Remote side of claudette: Claude Code plus the tools it needs on the host.
  programs.fuse.enable = true;

  environment.systemPackages = with pkgs; [
    claude-code
    sshfs
    bubblewrap
  ];
}
