{pkgs, ...}: {
  environment = {
    systemPackages = [pkgs.mise];

    variables = {
      MISE_CACHE_DIR = "/var/cache/mise";
      MISE_DATA_DIR = "/opt/mise";
      MISE_GLOBAL_CONFIG_FILE = "/etc/mise/config.toml";
      PATH = ["/opt/mise/shims"];
    };
  };

  programs.fish.interactiveShellInit = ''
    if status is-interactive
      mise activate fish | source
    end
  '';
}
