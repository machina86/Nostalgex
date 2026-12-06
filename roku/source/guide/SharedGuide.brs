' Copyright (c) 2026 nostalgex-roku contributors, MIT License.

' Adapt the server's scoped page to GuideView without accepting provider
' addresses or credentials from the guide. The selected Plex server is local.
function NxSharedGuide(page as Dynamic, sourceId as String, serverIndex as Integer, result as Object, channels as Object, bundles as Object) as Boolean
    if type(page) <> "roAssociativeArray" then return false
    if not NxIsNumber(page.validUntil) or not NxIsNumber(page.serverTimeSec) then return false
    if page.validUntil <= page.serverTimeSec or page.validUntil > page.serverTimeSec + 60 then return false
    if type(page.airings) <> "roArray" then return false
    if page.airings.Count() > 48 or serverIndex < 0 then return false
    keyPattern = CreateObject("roRegex", "^[0-9]{1,24}$", "")
    for each airing in page.airings
        if type(airing) <> "roAssociativeArray" then return false
        playback = airing.playback
        channel = airing.channel
        if type(playback) <> "roAssociativeArray" or type(channel) <> "roAssociativeArray" then return false
        if playback.providerKind <> "plex" or playback.providerServerId <> sourceId then return false
        key = NxToStr(playback.ratingKey)
        if not keyPattern.IsMatch(key) or playback.metadataPath <> "/library/metadata/" + key then return false
        if not NxIsNumber(airing.startSec) or not NxIsNumber(airing.endSec) then return false
        if airing.endSec <= airing.startSec or airing.endSec <= page.fromSec or airing.startSec >= page.toSec then return false
        if not NxIsNumber(channel.id) or not NxIsNumber(channel.number) then return false
        if channel.id < 1 or channel.number < 1 then return false
        if airing.type <> "movie" and airing.type <> "episode" then return false
        id = NxToStr(channel.id)
        if not channels.DoesExist(id) then
            channels[id] = { id: channel.id, number: channel.number, name: NxToStr(channel.name), color: "00D4FF", blocks: [] }
            result.channels.Push(channels[id])
            bundle = channel.bundle
            if type(bundle) = "roAssociativeArray" then
                bundleId = NxToStr(bundle.id)
                bundleName = NxToStr(bundle.name)
                if bundleId <> "" and bundleName <> "" then
                    if not bundles.DoesExist(bundleId) then
                        bundles[bundleId] = { id: bundleId, name: bundleName, channelIDs: [] }
                        result.bundles.Push(bundles[bundleId])
                        result.enabledBundles.Push(bundleId)
                    end if
                    bundles[bundleId].channelIDs.Push(channel.id)
                end if
            end if
        end if
        if channels[id].number <> channel.number or channels[id].name <> NxToStr(channel.name) then return false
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
    result.airingCount = result.airingCount + page.airings.Count()
    if result.validUntil = 0 or page.validUntil < result.validUntil then result.validUntil = page.validUntil
    return true
end function

function NxPreviewValidToken(token as String) as Boolean
    return CreateObject("roRegex", "^nx_device_[A-Za-z0-9_-]{43}$", "").IsMatch(token)
end function

function NxPreviewSavedToken(origin as String, sourceId as String) as String
    stored = NxServerSyncRegistry().Read("device")
    if stored = "" then return ""
    saved = ParseJson(stored)
    if type(saved) <> "roAssociativeArray" then return ""
    if saved.origin <> origin or saved.sourceId <> sourceId then return ""
    token = NxToStr(saved.token)
    if NxPreviewValidToken(token) then return token
    return ""
end function

function NxPreviewSaveToken(origin as String, sourceId as String, token as String) as Boolean
    reg = NxServerSyncRegistry()
    if not reg.Write("device", FormatJson({ origin: origin, sourceId: sourceId, token: token })) then return false
    if reg.Flush() then return true
    reg.Delete("device")
    reg.Flush()
    return false
end function

sub NxPreviewForgetToken()
    reg = NxServerSyncRegistry()
    reg.Delete("device")
    reg.Flush()
end sub
