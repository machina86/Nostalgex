' Copyright (c) 2026 nostalgex-roku contributors, MIT License.

' Adapt the server's scoped page to GuideView without accepting provider
' addresses or credentials from the guide. The selected Plex server is local.
function NxSharedGuide(page as Dynamic, sourceId as String, serverIndex as Integer) as Dynamic
    if type(page) <> "roAssociativeArray" then return invalid
    if not NxIsNumber(page.validUntil) or not NxIsNumber(page.serverTimeSec) then return invalid
    if page.validUntil <= page.serverTimeSec or page.validUntil > page.serverTimeSec + 60 then return invalid
    if type(page.airings) <> "roArray" then return invalid
    if page.airings.Count() > 48 or serverIndex < 0 then return invalid
    result = { channels: [], validUntil: page.validUntil, airingCount: page.airings.Count() }
    channels = {}
    keyPattern = CreateObject("roRegex", "^[0-9]{1,32}$", "")
    for each airing in page.airings
        if type(airing) <> "roAssociativeArray" then return invalid
        playback = airing.playback
        channel = airing.channel
        if type(playback) <> "roAssociativeArray" or type(channel) <> "roAssociativeArray" then return invalid
        if playback.providerKind <> "plex" or playback.providerServerId <> sourceId then return invalid
        key = NxToStr(playback.ratingKey)
        if not keyPattern.IsMatch(key) or playback.metadataPath <> "/library/metadata/" + key then return invalid
        if not NxIsNumber(airing.startSec) or not NxIsNumber(airing.endSec) then return invalid
        if airing.endSec <= airing.startSec then return invalid
        if not NxIsNumber(channel.id) or not NxIsNumber(channel.number) then return invalid
        if airing.type <> "movie" and airing.type <> "episode" then return invalid
        id = NxToStr(channel.id)
        if not channels.DoesExist(id) then
            if result.channels.Count() = 16 then return invalid
            channels[id] = { id: channel.id, number: channel.number, name: NxToStr(channel.name), color: "00D4FF", blocks: [] }
            result.channels.Push(channels[id])
        end if
        title = NxToStr(airing.title)
        episodeTitle = NxToStr(airing.episodeTitle)
        line = title
        if episodeTitle <> "" then line = title + " · " + episodeTitle
        channels[id].blocks.Push({
            startSec: airing.startSec, endSec: airing.endSec,
            ratingKey: key, serverIndex: serverIndex, type: airing.type,
            line: line, title: title, episodeTitle: episodeTitle,
            seasonNumber: NxNumberOr0(airing.season), episodeNumber: NxNumberOr0(airing.episode),
            contentRating: NxToStr(airing.contentRating), summary: "", year: "",
            duration: (airing.endSec - airing.startSec) / 60
        })
    end for
    return result
end function
