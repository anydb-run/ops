import ./service.nix {
  role = "compact";
  name = "anydb-compactd";
  oomScore = 200;
  execArgs = "--conf-dir /etc/anydb";
  extraConditionPaths = ["/etc/anydb/node.nt"];
  extra = {
    IOSchedulingClass = "best-effort";
    IOSchedulingPriority = 4;
  };
}
