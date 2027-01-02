{
  config,
  pkgs,
  ...
}: {
  environment.systemPackages = with pkgs; [
    perf
    bpftrace
    bcc
    inferno
    sysstat
    strace
    tcpdump
    wireshark-cli
    iperf3
    postgresql
    hyperfine
    valkey
    memtier-benchmark
    awscli2
  ];
}
