{
  isVm,
  rawLv,
  lib,
  ...
}: let
  rawLvRule = suffix: ''
    ACTION=="add|change", KERNEL=="dm-*", ENV{DM_VG_NAME}=="vg0", ENV{DM_LV_NAME}=="anydb_raw${suffix}", SYMLINK+="anydb/raw${suffix}", OWNER="anydb", GROUP="anydb", MODE="0660", ATTR{queue/add_random}="0", ATTR{queue/read_ahead_kb}="0"
  '';
in {
  services.udev.extraRules =
    lib.optionalString isVm ''
      # Virtualized disks on KVM (including ARM64 virtio disks marked ROTA=1)
      # perform best with the none scheduler, rotational=0, strict rq_affinity, and bounded read-ahead.
      # Write rotational/add_random/rq_affinity before read_ahead_kb because committing queue limits on Linux 6.12+ resets bdi read-ahead.
      ACTION=="add|change", KERNEL=="sd[a-z]|vd[a-z]|nvme[0-9]n[0-9]", ATTR{removable}=="0", ATTR{queue/scheduler}="none", ATTR{queue/rotational}="0", ATTR{queue/add_random}="0", ATTR{queue/rq_affinity}="2", ATTR{queue/read_ahead_kb}="128"
    ''
    + lib.optionalString rawLv (
      ''
        # Expose stable zero-config symlinks for AnyDB RawBlockVol auto-discovery (single and raw0..raw15 multi-drive).
        # Write add_random before read_ahead_kb because committing queue limits on Linux 6.12+ resets bdi read-ahead.
        ACTION=="add|change", KERNEL=="dm-*", ENV{DM_VG_NAME}=="vg0", ENV{DM_LV_NAME}=="anydb_raw", SYMLINK+="anydb/raw", OWNER="anydb", GROUP="anydb", MODE="0660", ATTR{queue/add_random}="0", ATTR{queue/read_ahead_kb}="0"
      ''
      + lib.concatMapStrings (idx: rawLvRule (toString idx)) (lib.range 0 15)
    );
}
