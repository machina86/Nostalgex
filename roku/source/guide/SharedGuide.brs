' Copyright (c) 2026 nostalgex-roku contributors, MIT License.

' Adapt the server's scoped page to GuideView without accepting provider
' addresses or credentials from the guide. The selected Plex server is local.
function NxSharedGuideValidity(page as Object) as Boolean
    if not NxIsNumber(page.validUntil) or not NxIsNumber(page.serverTimeSec) then return false
    return page.validUntil > page.serverTimeSec and page.validUntil <= page.serverTimeSec + 60
end function

function NxSharedGuide(page as Dynamic, sourceId as String, serverIndex as Integer, result as Object, channels as Object, bundles as Object) as Boolean
    if type(page) <> "roAssociativeArray" then return false
    if not NxSharedGuideValidity(page) then return false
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
        block = {
            startSec: airing.startSec, endSec: airing.endSec,
            ratingKey: key, serverIndex: serverIndex, type: airing.type,
            videoCodec: NxToStr(airing.videoCodec), audioCodec: NxToStr(airing.audioCodec),
            line: line, title: title, episodeTitle: episodeTitle,
            seasonNumber: NxNumberOr0(airing.season), episodeNumber: NxNumberOr0(airing.episode),
            contentRating: NxToStr(airing.contentRating), summary: "", year: "",
            duration: (airing.endSec - airing.startSec) / 60
        }
        showKey = NxToStr(airing.showKey)
        if airing.type = "episode" and NxIsString(airing.showKey) and keyPattern.IsMatch(showKey) and showKey <> key then block.showKey = showKey
        channels[id].blocks.Push(block)
    end for
    result.airingCount = result.airingCount + page.airings.Count()
    if result.validUntil = 0 or page.validUntil < result.validUntil then result.validUntil = page.validUntil
    return true
end function

function NxPreviewValidToken(token as String) as Boolean
    return CreateObject("roRegex", "^nx_device_[A-Za-z0-9_-]{43}$", "").IsMatch(token)
end function

function NxNormalizeSyncOrigin(value as String) as String
    address = LCase(value.Trim())
    if Len(address) > 270 then return ""
    scheme = "https://"
    if Left(address, 7) = "http://" then
        scheme = "http://"
        address = Mid(address, 8)
    end if
    if Left(address, 8) = "https://" then address = Mid(address, 9)
    if Right(address, 1) = "/" then address = Left(address, Len(address) - 1)
    label = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?"
    pattern = CreateObject("roRegex", "^" + label + "([.]" + label + ")*(:[1-9][0-9]{0,4})?$", "")
    if not pattern.IsMatch(address) then return ""
    parts = address.Split(":")
    if Len(parts[0]) > 253 then return ""
    defaultPort = 443
    if scheme = "http://" then
        octets = parts[0].Split(".")
        if octets.Count() <> 4 then return ""
        for each octet in octets
            if not CreateObject("roRegex", "^(0|[1-9][0-9]{0,2})$", "").IsMatch(octet) or Val(octet) > 255 then return ""
        end for
        a = Val(octets[0])
        b = Val(octets[1])
        if not (a = 10 or (a = 192 and b = 168) or (a = 172 and b >= 16 and b <= 31)) then return ""
        defaultPort = 80
    end if
    if parts.Count() = 2 then
        portNumber = Val(parts[1])
        if portNumber > 65535 then return ""
        if portNumber = defaultPort then address = parts[0]
    end if
    return scheme + address
end function

function NxPairingApprovalUrl(origin as String, code as String) as String
    if NxNormalizeSyncOrigin(origin) <> origin or origin = "" then return ""
    code = UCase(code.Replace("-", ""))
    if not CreateObject("roRegex", "^([0-9A-F]{32}|[2-9A-HJ-NP-Z]{8})$", "").IsMatch(code) then return ""
    return origin + "/plex-tuner.html#approve-tv=" + code
end function

function NxSyncAddressCandidates(value as String) as Object
    address = LCase(value.Trim())
    origin = NxNormalizeSyncOrigin(address)
    candidates = []
    if origin = "" then return candidates
    candidates.Push(origin)
    if Left(address, 8) = "https://" or Left(address, 7) = "http://" then return candidates
    if Right(address, 1) = "/" then address = Left(address, Len(address) - 1)
    if address.Instr(":") < 0 then address = address + ":8080"
    lan = NxNormalizeSyncOrigin("http://" + address)
    if lan <> "" then candidates.Push(lan)
    return candidates
end function

function NxSyncServerId(status as Dynamic, protectedHttp = false as Boolean) as String
    if type(status) <> "roAssociativeArray" then return ""
    if status.service <> "nostalgex" or status.apiVersion <> 1 then return ""
    if type(status.server) <> "roAssociativeArray" or type(status.capabilities) <> "roArray" then return ""
    capability = "roku_pairing"
    if protectedHttp then capability = "roku_http_pairing"
    if not NxHasValue(status.capabilities, capability) then return ""
    id = NxToStr(status.server.id)
    if not NxSyncValidServerId(id) then return ""
    return id
end function

function NxSyncValidServerId(id as String) as Boolean
    return CreateObject("roRegex", "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", "").IsMatch(id)
end function

function NxSyncDiscoveryReply(text as String, nonce as String) as Dynamic
    reply = ParseJson(text)
    if type(reply) <> "roAssociativeArray" then return invalid
    if reply.service <> "nostalgex" or reply.apiVersion <> 1 or reply.nonce <> nonce then return invalid
    origin = NxToStr(reply.origin)
    if origin = "" or NxNormalizeSyncOrigin(origin) <> origin then return invalid
    name = NxToStr(reply.name)
    id = NxToStr(reply.id)
    if Len(name) = 0 or Len(name) > 64 or not NxSyncValidServerId(id) then return invalid
    if CreateObject("roRegex", "[[:cntrl:]]", "").IsMatch(name) then return invalid
    return { origin: origin, name: name, id: id, ready: reply.ready = true }
end function

function NxDiscoverSyncServers() as Object
    found = []
    socket = CreateObject("roDatagramSocket")
    if socket = invalid then return found
    nonce = LCase(CreateObject("roDeviceInfo").GetRandomUUID().Replace("-", ""))
    port = CreateObject("roMessagePort")
    destination = CreateObject("roSocketAddress")
    destination.SetAddress("255.255.255.255:8328")
    socket.SetMessagePort(port)
    socket.SetBroadcast(true)
    socket.SetSendToAddress(destination)
    socket.NotifyReadable(true)
    socket.SendStr("NOSTALGEX-DISCOVER/1 " + nonce)
    clock = CreateObject("roTimespan")
    seen = {}
    while found.Count() < 6
        remaining = 2000 - clock.TotalMilliseconds()
        if remaining <= 0 then exit while
        msg = Wait(remaining, port)
        if msg = invalid then exit while
        if type(msg) = "roSocketEvent" and socket.IsReadable() then
            reply = NxSyncDiscoveryReply(socket.ReceiveStr(1024), nonce)
            if reply <> invalid and not seen.DoesExist(reply.origin) then
                seen[reply.origin] = true
                found.Push(reply)
            end if
        end if
    end while
    socket.Close()
    return found
end function

function NxSavedSyncLink() as Dynamic
    stored = NxServerSyncRegistry().Read("device")
    if stored = "" then return invalid
    saved = ParseJson(stored)
    if type(saved) <> "roAssociativeArray" then return invalid
    return saved
end function

function NxSavedSyncOrigin() as String
    saved = NxSavedSyncLink()
    if saved = invalid or NxToStr(saved.serverId) = "" then return ""
    return NxNormalizeSyncOrigin(NxToStr(saved.origin))
end function

function NxPreviewSavedToken(origin as String, sourceId as String) as String
    saved = NxSavedSyncLink()
    if saved = invalid then return ""
    if saved.origin <> origin or saved.sourceId <> sourceId then return ""
    token = NxToStr(saved.token)
    if NxPreviewValidToken(token) then return token
    return ""
end function

function NxPreviewSaveToken(origin as String, sourceId as String, token as String, serverId = "" as String, httpKey = "" as String, httpTicket = "" as String) as Boolean
    reg = NxServerSyncRegistry()
    if not reg.Write("device", FormatJson({ origin: origin, sourceId: sourceId, token: token, serverId: serverId,
        httpKey: httpKey, httpTicket: httpTicket })) then return false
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
