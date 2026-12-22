{pkgs, ...}: {
  users.defaultUserShell = pkgs.fish;
  users.users.root.shell = pkgs.fish;

  programs.fish = {
    enable = true;
    useBabelfish = true;
    generateCompletions = false;
    shellInit = ''
      if test -z "$__NIXOS_SET_ENVIRONMENT_DONE"
        source /etc/fish/setEnvironment.fish
      end
    '';
  };

  home-manager.sharedModules = [
    {
      programs = {
        fish = {
          enable = true;
          generateCompletions = false;
        };
        atuin = {
          enable = true;
          flags = ["--disable-up-arrow"];
          settings = {
            enter_accept = true;
            auto_sync = true;
            sync_frequency = "5m";
            inline_height = 22;
          };
        };
      };
    }
  ];
}
