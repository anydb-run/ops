{...}: {
  zramSwap = {
    enable = true;
    algorithm = "zstd";
    memoryPercent = 100;
    memoryMax = 8 * 1024 * 1024 * 1024;
  };

  # This profile has compressed swap only.
  boot.kernel.sysctl = {
    "vm.page-cluster" = 0;
    "vm.swappiness" = 100;
  };
}
