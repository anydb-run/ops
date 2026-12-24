import ./service.nix {
  role = "srv";
  name = "anydbd";
  oomScore = -300;
  extra = {
    LimitNOFILE = 2097152;
    RuntimeDirectory = "anydb";
    RuntimeDirectoryMode = "0750";
  };
}
