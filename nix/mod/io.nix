{
  host,
  isVm,
  lib,
  ...
}: let
  rawLv = (host.raw_lv_size or "") != "";
in {
  services.udev.extraRules =
    lib.optionalString isVm ''
      # Virtualized disks on KVM (including ARM64 virtio disks marked ROTA=1)
      # perform best with the none scheduler, rotational=0, strict rq_affinity, and bounded read-ahead.
      # Write rotational/add_random/rq_affinity before read_ahead_kb because committing queue limits on Linux 6.12+ resets bdi read-ahead.
      ACTION=="add|change", KERNEL=="sd[a-z]|vd[a-z]|nvme[0-9]n[0-9]", ATTR{removable}=="0", ATTR{queue/scheduler}="none", ATTR{queue/rotational}="0", ATTR{queue/add_random}="0", ATTR{queue/rq_affinity}="2", ATTR{queue/read_ahead_kb}="128"
    ''
    + lib.optionalString rawLv ''
      # Expose a stable zero-config symlink for AnyDB RawBlockVol auto-discovery.
      # Write add_random before read_ahead_kb because committing queue limits on Linux 6.12+ resets bdi read-ahead.
      ACTION=="add|change", KERNEL=="dm-*", ENV{DM_VG_NAME}=="vg0", ENV{DM_LV_NAME}=="anydb_raw", SYMLINK+="anydb/raw", OWNER="anydb", GROUP="anydb", MODE="0660", ATTR{queue/add_random}="0", ATTR{queue/read_ahead_kb}="0"
    '';
}
