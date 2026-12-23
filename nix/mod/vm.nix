{host, ...}: let
  rawLv = (host.raw_lv_size or "") != "";
in {
  boot.kernel.sysctl = {
    "kernel.io_uring_disabled" = 0;
    "vm.max_map_count" = 1048576;
    "vm.vfs_cache_pressure" = 50;
    # Keep database working sets resident on raw-volume nodes; lean on zram elsewhere.
    "vm.swappiness" = if rawLv then 10 else 60;
  };
}
