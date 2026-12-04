{
  lib,
  chatgpt,
  symlinkJoin,
  writeShellScript,
}:

let
  launcher = writeShellScript "launch-chatgpt" ''
    flags=(--wayland-text-input-version=3)
    flags_file="''${XDG_CONFIG_HOME:-$HOME/.config}/chatgpt-flags.conf"
    if [[ -r "$flags_file" ]]; then
      while IFS= read -r flag || [[ -n "$flag" ]]; do
        flag="''${flag%$'\r'}"
        flag="''${flag#"''${flag%%[![:space:]]*}"}"
        flag="''${flag%"''${flag##*[![:space:]]}"}"
        [[ -z "$flag" || "$flag" == \#* ]] || flags+=("$flag")
      done < "$flags_file"
    fi
    if [[ "''${0##*/}" == codex-desktop ]]; then
      set -- codex:// "$@"
    fi
    exec ${lib.getExe chatgpt} "''${flags[@]}" "$@"
  '';
in
symlinkJoin {
  pname = "chatgpt-desktop";
  inherit (chatgpt) version;
  paths = [ chatgpt ];
  postBuild = ''
    ln -sf ${launcher} "$out/bin/chatgpt"
    ln -s chatgpt "$out/bin/chatgpt-desktop"
    ln -s chatgpt "$out/bin/codex-desktop"
  '';
  meta.mainProgram = "chatgpt-desktop";
}
