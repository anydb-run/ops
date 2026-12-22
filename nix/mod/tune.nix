{config, host, pkgs, ...}: {
  systemd.services.sys-tune = {
    description = "Size socket buffers, writeback and Nix builds";
    after = ["systemd-sysctl.service" "local-fs.target" "auto-grow-root.service"];
    before = ["nix-daemon.service" "anydbd.service" "anydb-compactd.service" "easytier.service"];
    wantedBy = ["multi-user.target" "nix-daemon.service"];
    environment.NOFILE = toString config.boot.kernel.sysctl."fs.nr_open";
    environment.CT_BUCKETS = toString (host.conntrack_buckets or 0);
    path = [pkgs.coreutils];
    script = builtins.readFile ./tune.sh;
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
  };
}
