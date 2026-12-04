{ inputs }:

final: prev:

let
  inherit (prev.stdenv.hostPlatform) system;
  multiverse = inputs.multiverse.multiverse.${system};
  nurPackages = import ../nur/overlay.nix final prev;
  # These proprietary clients still link against GTK2 and Baidu needs gtkmm 2.4.
  gtk2Pkgs = import inputs.nixpkgs-gtk2 {
    inherit system;
    config = { inherit (prev.config) allowUnfree; };
  };
  # Exact versions avoid parsing the revision history required by fast.at.
  unstableVersions = {
    atuin = "18.23.0";
    dae = "2.1.1";
    hysteria = "2.13.0";
    localsend = "1.18.0";
  };
in
{
  inherit (nurPackages)
    antigravity-cli
    harmonyos-sans
    spflashtool6
    xlog
    ;

  baidunetdisk = nurPackages.baidunetdisk.override { inherit (gtk2Pkgs) buildFHSEnv; };
  dingtalk = nurPackages.dingtalk.override { inherit (gtk2Pkgs) buildFHSEnv; };

  qq = nurPackages.qq.override {
    # GUI launchers may not inherit NIXOS_OZONE_WL from the Wayland session.
    commandLineArgs = prev.lib.escapeShellArgs [
      "--ozone-platform=wayland"
      "--enable-features=WaylandWindowDecorations"
      "--enable-wayland-ime=true"
      "--wayland-text-input-version=3"
    ];
  };

  # Keep Blender and the system HIP runtime on the same stable package set.
  blender = prev.blender.override {
    rocmSupport = true;
  };

  # NTFS3 mounts need no NTFS-3G tools; both packages only add them to PATH.
  os-prober = prev.os-prober.override { ntfs3g = null; };
  udisks = prev.udisks.override { ntfs3g = null; };

  unstable = builtins.mapAttrs (
    name: version:
    multiverse.fast.version name version
    // {
      # fast packages omit metadata; NixOS modules need these fields for getExe
      # and module maintainers, without forcing the real derivation via .eval.
      meta = {
        mainProgram = if name == "localsend" then "localsend_app" else name;
        maintainers = [ ];
      };
    }
  ) unstableVersions;
}
