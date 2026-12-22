import ./service.nix {
  role = "compact";
  name = "anydb-compactd";
  oomScore = 200;
  extra = {
    IOSchedulingClass = "best-effort";
    IOSchedulingPriority = 4;
  };
}
