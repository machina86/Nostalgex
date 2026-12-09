' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
'
' PosterTask fetches these paths using the local provider session.
' Saved films can use the poster address derived from their rating key.
function NxPosterRef(b as Dynamic, kind as String) as Dynamic
    if b = invalid then return invalid
    key = NxToStr(b.ratingKey)
    if key = "" or not NxIsNumber(b.serverIndex) then return invalid
    if kind = "jellyfin" or kind = "emby" then
        paths = NxMbPosterPaths(b)
    else if kind = "plex" then
        paths = NxPosterPaths(b, key)
    else
        return invalid
    end if
    if paths.Count() = 0 then return invalid
    return { path: paths[0], paths: paths, serverIndex: b.serverIndex, kind: kind }
end function

' Jellyfin and Emby use Primary images, 300 pixels wide.
function NxMbPosterPaths(b as Object) as Object
    paths = []
    if NxToStr(b.type) = "episode" then
        season = NxToStr(b.parentRatingKey)
        if season <> "" and season <> "invalid" then paths.Push(NxMbPrimaryPath(season))
        show = NxToStr(b.showKey)
        if show <> "" and show <> "invalid" and show <> season then paths.Push(NxMbPrimaryPath(show))
    else
        paths.Push(NxMbPrimaryPath(NxToStr(b.ratingKey)))
    end if
    return paths
end function

function NxMbPrimaryPath(id as String) as String
    return "/Items/" + NxUrlEncode(id) + "/Images/Primary?maxWidth=300"
end function

' TV uses the season poster first, then the series poster.
function NxPosterPaths(b as Object, key as String) as Object
    paths = []
    if NxToStr(b.type) = "episode" then
        season = NxToStr(b.parentRatingKey)
        if season <> "" then paths.Push("/library/metadata/" + season + "/thumb")
        show = NxToStr(b.showKey)
        if show <> "" and show <> "invalid" and show <> season then paths.Push("/library/metadata/" + show + "/thumb")
    else
        own = NxToStr(b.thumb)
        if own = "" then own = "/library/metadata/" + key + "/thumb"
        paths.Push(own)
    end if
    return paths
end function

' thumbnailURL(for:width:), less the token.
function NxPlexPosterUrl(base as String, path as String, width as Integer) as String
    return base + "/photo/:/transcode?url=" + NxUrlEncode(path) + "&width=" + width.ToStr() + "&height=" + (width * 3 \ 2).ToStr()
end function

' Where a poster is saved, one file per address so a Poster node never shows
' a cached picture for another item. Earlier ones are deleted first.
function NxPosterFile(path as String) as String
    name = ""
    for i = 1 to Len(path)
        c = Mid(path, i, 1)
        if (c >= "0" and c <= "9") or (LCase(c) >= "a" and LCase(c) <= "z") then name = name + c else name = name + "_"
    end for
    return "tmp:/nx-poster-" + Right(name, 80) + ".jpg"
end function
