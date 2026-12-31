{lib, ...}: {
  zramSwap = {
    enable = true;
    algorithm = "zstd";
    memoryPercent = 100;
    memoryMax = 8 * 1024 * 1024 * 1024;
  };

  # This profile has compressed swap only; host VM tuning may lower it.
  boot.kernel.sysctl = {
    "vm.page-cluster" = 0;
    "vm.swappiness" = lib.mkDefault 100;
  };
}
