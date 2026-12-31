rawLv: let
  base = ["noatime" "ssd" "space_cache=v2" "discard=async" "compress=zstd:6"];
  secure = ["nodev" "nosuid"];
  volume = name: mountpoint: extra: {
    inherit name mountpoint;
    options = base ++ extra;
    neededForBoot = builtins.elem mountpoint ["/" "/nix" "/var/lib" "/var/log"];
    noCow = builtins.elem mountpoint ["/mnt/db" "/tmp" "/var/tmp"];
  };
in
  [
    (volume "@root" "/" [])
    (volume "@nix" "/nix" secure)
    (volume "@opt" "/opt" [])
    (volume "@home" "/home" secure)
    (volume "@root_home" "/root" secure)
    (volume "@var_log" "/var/log" (secure ++ ["noexec"]))
    (volume "@var_cache" "/var/cache" secure)
    (volume "@var_lib" "/var/lib" [])
    (volume "@tmp" "/tmp" secure)
    (volume "@var_tmp" "/var/tmp" secure)
  ]
  ++ (
    if rawLv
    then []
    else [(volume "@db" "/mnt/db" secure)]
  )
