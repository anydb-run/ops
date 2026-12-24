# Standalone test builds only. Boot profiles always import the baseline.
{pkgs}: let
  inherit (pkgs) lib stdenv;
  base = import ./default.nix {inherit pkgs;};
  tune = {
    x86_64-linux = "znver1";
    aarch64-linux = "neoverse-n1";
  }.${stdenv.hostPlatform.system};
  llvm = pkgs.llvmPackages_21;
  tools = [
    # Keep the host tools on the native Nix stdenv, including the host linker.
    "LLVM_LINK=${lib.getBin llvm.llvm}/bin/llvm-link"
    "LLVM_IAS=1"
    "CC=${lib.getBin llvm.clang-unwrapped}/bin/clang"
    "LD=${lib.getBin llvm.lld}/bin/ld.lld"
  ] ++ map (tool: "${lib.toUpper tool}=${lib.getBin llvm.llvm}/bin/llvm-${tool}") [
    "ar" "nm" "objdump" "objcopy" "readelf" "strip"
  ];
  withConfig = flags: edit: checks: base.override {
    extraMakeFlags = flags;
    configfile = base.configfile.overrideAttrs (old: {
      buildPhase = old.buildPhase + ''
        scripts/config ${edit}
        make ARCH=${stdenv.hostPlatform.linuxArch} ${lib.escapeShellArgs flags} olddefconfig
        for flag in ${checks} DEBUG_INFO_BTF=y MODULES=y DEFAULT_BBR=y; do
          grep -Fxq "CONFIG_$flag" .config || { echo "Missing $flag" >&2; exit 1; }
        done
      '';
    });
  };
in {
  guest-kernel-tuned = base.override {extraMakeFlags = ["KCFLAGS=-mtune=${tune}"];};
  guest-kernel-cpu64 = withConfig [] "--set-val NR_CPUS 64" "NR_CPUS=64";
  guest-kernel-thinlto = withConfig tools
    "--disable LTO_NONE --disable LTO_CLANG_FULL --enable LTO_CLANG_THIN"
    "CC_IS_CLANG=y LD_IS_LLD=y AS_IS_LLVM=y LTO_CLANG_THIN=y";
}
