{
  lib,
  sshPub,
  ...
}: let
  keys = lib.filter (line: line != "" && !lib.hasPrefix "#" line) (
    map lib.strings.trim (lib.splitString "\n" sshPub)
  );
in {
  assertions = [
    {
      assertion = keys != [];
      message = "Generate .gen/ssh.pub before building a key-only system.";
    }
  ];

  services.openssh = {
    enable = true;
    settings = {
      PermitRootLogin = "prohibit-password";
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      MaxAuthTries = 3;
      LoginGraceTime = 20;
      MaxStartups = "10:30:60";
      AddressFamily = "any";
      UseDns = false;
      ClientAliveInterval = 60;
      ClientAliveCountMax = 3;
    };
  };

  environment.etc."ssh/ssh_config".text = ''
    StrictHostKeyChecking accept-new
    ControlMaster auto
    ControlPath ~/.ssh/control-%C
    ControlPersist 60s
  '';

  users.users.root.openssh.authorizedKeys.keys = keys;
}
