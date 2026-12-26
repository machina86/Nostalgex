' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
'
' RETRO MODE, as the Apple TV app's (AppState.retroMode, on unless switched
' off; Views/Settings/SettingsPlaybackView): the guide's video cropped to 4:3 under a CRT
' overlay, and full screen under the same overlay (RetroLook, upstream
' e48cdc1).

function NxRetroMode() as Boolean
    return NxRegSection("player").Read("retro") <> "0"
end function

sub NxSaveRetroMode(on as Boolean)
    reg = NxRegSection("player")
    if on then reg.Write("retro", "1") else reg.Write("retro", "0")
    reg.Flush()
end sub

' Preserve the original per-TV reload switch. Only shared playback reads this.
function NxVideoResizeMode() as String
    value = NxRegSection("player").Read("reloadOnResize")
    if value = "1" then return "reload"
    if value = "scale" then return "scale"
    return "normal"
end function

sub NxCycleVideoResizeMode()
    reg = NxRegSection("player")
    mode = NxVideoResizeMode()
    if mode = "normal" then
        reg.Write("reloadOnResize", "scale")
    else if mode = "scale" then
        reg.Write("reloadOnResize", "1")
    else
        reg.Delete("reloadOnResize")
    end if
    reg.Flush()
end sub
