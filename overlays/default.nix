final: prev:

let
  nurPackages = import ../nur/overlay.nix final prev;
in
{
  inherit (nurPackages)
    antigravity-cli
    baidunetdisk
    dingtalk
    harmonyos-sans
    sable-desktop-bin
    spflashtool6
    xlog
    ;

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
}
