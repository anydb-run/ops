{
  lib,
  pkgs,
  isVm,
  ...
}: let
  nofile = 4194304;
  nproc = 65536;
in {
  nix = {
    daemonCPUSchedPolicy = "batch";
    daemonIOSchedClass = "idle";
  };

  boot = {
    binfmt = {
      emulatedSystems = lib.optionals (pkgs.stdenv.hostPlatform.system == "x86_64-linux") [
        "aarch64-linux"
      ];
      preferStaticEmulators = true;
    };
    kernel.sysctl = {
      "kernel.panic" = 10;
      "kernel.unprivileged_bpf_disabled" = 1;
      "kernel.dmesg_restrict" = 1;
      "fs.nr_open" = nofile;
    };
    kernelParams = ["transparent_hugepage=madvise"];
    blacklistedKernelModules = lib.optionals isVm [
      "cfg80211"
      "rfkill"
      "bluetooth"
      "btusb"
      "psmouse"
      "mousedev"
      "joydev"
      "pcspkr"
      "snd"
      "soundcore"
    ];
  };

  systemd.oomd.enable = false;

  users.users.root.linger = true;

  systemd.settings.Manager = {
    DefaultLimitNOFILE = "1024:${toString nofile}";
    DefaultLimitNPROC = nproc;
    DefaultTasksMax = nproc;
  };

  security.pam.loginLimits = [
    {
      domain = "*";
      type = "-";
      item = "nproc";
      value = toString nproc;
    }
    {
      domain = "*";
      type = "hard";
      item = "nofile";
      value = toString nofile;
    }
  ];

  hardware.enableRedistributableFirmware = !isVm;
}
