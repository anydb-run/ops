{
  pkgs,
  ver,
  ...
}: let
  jcVer = ver.soft.jcode;
  sys = pkgs.stdenv.hostPlatform.system;
  archSlug =
    if sys == "aarch64-linux"
    then "linux-aarch64"
    else "linux-x86_64";
  jcTar = pkgs.fetchurl {
    url = "https://github.com/1jehuang/jcode/releases/download/v${jcVer}/jcode-${archSlug}.tar.gz";
    hash = ver.softHash.jcode.${sys};
  };
  jcode = pkgs.stdenvNoCC.mkDerivation {
    pname = "jcode";
    version = jcVer;
    src = jcTar;
    sourceRoot = ".";
    dontStrip = true;
    nativeBuildInputs = [pkgs.autoPatchelfHook pkgs.makeWrapper];
    buildInputs = [pkgs.glibc pkgs.stdenv.cc.cc.lib];
    installPhase = ''
      mkdir -p $out/libexec/jcode $out/bin
      if [ -f jcode-${archSlug}.bin ]; then
        install -m 0755 jcode-${archSlug} $out/libexec/jcode/jcode-${archSlug}
        install -m 0755 jcode-${archSlug}.bin $out/libexec/jcode/jcode-${archSlug}.bin
        bin=$out/libexec/jcode/jcode-${archSlug}
      else
        install -m 0755 jcode-${archSlug} $out/libexec/jcode/jcode
        bin=$out/libexec/jcode/jcode
      fi
      makeWrapper $bin $out/bin/jcode --set-default JCODE_NO_UPDATE 1
    '';
  };
in {
  environment.systemPackages = [jcode];
}
