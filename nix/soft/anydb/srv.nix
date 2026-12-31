import ./service.nix {
  role = "srv";
  requires = ["auto-grow-root.service"];
  after = ["auto-grow-root.service" "anydb-peers-fw.service" "sys-tune.service"];
  name = "anydbd";
  configFile = "/etc/anydb/srv/node.nt";
  execScript = (builtins.readFile ./srv-config.sh) + "\n" + (builtins.readFile ./srv-start.sh);
  oomScore = -300;
  extra = {
    LimitNOFILE = 2097152;
    RuntimeDirectory = "anydb";
    RuntimeDirectoryMode = "0750";
  };
}
