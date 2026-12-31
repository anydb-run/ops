{
  host,
  pkgs,
  ...
}: {
  systemd.services.auto-grow-root = {
    description = "Auto-grow root partition/LVM and Btrfs filesystem";
    after = ["local-fs.target"];
    wantedBy = ["multi-user.target"];
    restartIfChanged = false;
    unitConfig.ConditionPathIsReadWrite = "/";
    environment = {
      RAW_LV_SIZE = host.raw_lv_size or "";
      ROOT_LV_SIZE = host.root_lv_size or "";
      MIN_ROOT_SIZE = host.min_root_size or "";
      RAW_LV_CNT = toString (host.raw_lv_cnt or (if (host.raw_lv_size or "") == "" then 0 else 1));
    };
    path = with pkgs; [coreutils util-linux gptfdisk cloud-utils btrfs-progs lvm2];
    script = builtins.readFile ./grow.sh;
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
  };
}
