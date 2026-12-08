' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
' Pair to the selected server and keep its shared guide current while it runs.
' Plex credentials and device bearers stay on the Task thread.
sub init()
    m.top.functionName = "runPairingPreview"
end sub

sub runPairingPreview()
    if m.top.discover = true then
        m.top.discovered = NxDiscoverSyncServers()
        return
    end if
    if NxToStr(m.top.probeAddress) <> "" then
        m.top.addressResult = NxProbeSyncAddress(m.top.probeAddress)
        return
    end if
    origin = m.top.origin
    protectedHttp = Left(origin, 7) = "http://"
    if origin = "" or NxNormalizeSyncOrigin(origin) <> origin or (protectedHttp and m.top.manualOrigin <> true) then
        m.top.status = "unavailable"
        return
    end if
    m.previewCertificates = "common:/certs/ca-bundle.crt"
    if m.top.useTestCa = true then
        info = CreateObject("roAppInfo")
        if not info.IsDev() or NxDataSpace() <> "nxtest" or origin <> info.GetValue("nx_pairing_preview_origin") then
            m.top.status = "unavailable"
            return
        end if
        m.previewCertificates = "pkg:/data/roku-preview-ca.pem"
        if ReadAsciiFile(m.previewCertificates) = "" then
            m.top.status = "unavailable"
            return
        end if
    end if
    saved = NxPreviewSavedToken(origin, m.top.providerServerId)
    m.previewServerId = ""
    m.previewHttpChannel = invalid
    if m.top.manualOrigin = true then
        m.top.status = "checking_server"
        status = checkSyncServer(origin, saved <> "")
        if status <> "" then
            if m.top.disconnect then
                NxPreviewForgetToken()
                status = "cleanup_failed"
            end if
            m.top.status = status
            return
        end if
    end if
    if protectedHttp and saved <> "" then
        link = NxSavedSyncLink()
        key = NxToStr(link.httpKey)
        handle = NxToStr(link.httpTicket)
        if not NxRokuHttpHex(key, 64) or handle = "" then
            m.top.status = "pair_again"
            return
        end if
        m.previewHttpChannel = { key: key, handle: handle }
    end if
    if m.top.disconnect then
        if saved = "" then
            m.top.status = "disconnected"
        else
            m.top.status = NxPreviewDisconnect(origin, saved)
        end if
        return
    end if
    proof = NxPlexLoadToken()
    if not CreateObject("roRegex", "^[A-Za-z0-9._~+/-]{1,4096}={0,2}$", "").IsMatch(proof) then
        m.top.status = "proof_failed"
        return
    end if
    m.top.status = "resolving"
    m.previewServerIndex = NxPreviewResolveSource(m.top.providerServerId)
    if m.top.cancel then
        m.top.status = "cancelled"
        return
    end if
    if m.previewServerIndex < 0 then
        m.top.status = "plex_unreachable"
        return
    end if
    if saved <> "" then
        m.top.status = NxPreviewUseGuide(origin, saved, proof)
        return
    end if
    base = "/api/v1/pairing/"
    startBody = FormatJson({ "label": "Roku Server Sync", "providerServerId": m.top.providerServerId })
    clock = CreateObject("roTimespan")
    if protectedHttp then
        started = NxPreviewWaitForHttpSetup(origin, startBody, clock)
        if started = invalid then return
    else
        started = NxPreviewRequest(origin, base + "requests", "", startBody)
    end if
    if started.code <> 201 or type(started.json) <> "roAssociativeArray" then
        m.top.status = "unavailable"
        return
    end if
    code = NxToStr(started.json["deviceCode"])
    if not CreateObject("roRegex", "^[A-Za-z0-9_-]{43}$", "").IsMatch(code) then
        m.top.status = "unavailable"
        return
    end if
    m.top.status = NxPreviewPairingSession(origin, code, proof, started.json, clock)
end sub

function NxProbeSyncAddress(address as String) as Object
    candidates = NxSyncAddressCandidates(address)
    for each origin in candidates
        reply = NxServerRequest("GET", origin + "/api/v1/status", { "Accept": "application/json" }, "", 5000, false, "common:/certs/ca-bundle.crt")
        if reply.code = 200 then
            id = NxSyncServerId(reply.json, Left(origin, 7) = "http://")
            if id <> "" then return { origin: origin, id: id }
            exit for
        end if
        failure = LCase(NxToStr(reply.failure))
        if reply.code = -51 or reply.code = -60 or (reply.code < 0 and failure.Instr("certificate") >= 0) then
            return { error: "certificate" }
        end if
        ' Plain HTTP listeners can answer a TLS ClientHello with plaintext.
        plaintext = reply.code = -35 and (failure.Instr("wrong version number") >= 0 or failure.Instr("unknown protocol") >= 0)
        if reply.code <> -7 and not plaintext then
            ' If Roku gives an ambiguous transport error, let the user
            ' explicitly choose to probe the derived private LAN address.
            if reply.code <= 0 and candidates.Count() = 2 and origin = candidates[0] then return { error: "https_unavailable" }
            exit for
        end if
    end for
    return { error: "unavailable" }
end function

function NxPreviewWaitForHttpSetup(origin as String, body as String, pairingClock as Object) as Dynamic
    device = CreateObject("roDeviceInfo")
    invite = Left(NxRokuHttpHash(device.GetRandomUUID() + device.GetRandomUUID()), 32)
    key = NxRokuHttpHash("nostalgex-http-key:" + invite)
    handle = Left(NxRokuHttpHash("nostalgex-http-id:" + invite), 32)
    if not NxRokuHttpHex(invite, 32) or not NxRokuHttpHex(key, 64) or not NxRokuHttpHex(handle, 32) then
        m.top.status = "unavailable"
        return invalid
    end if
    m.previewHttpChannel = { key: key, handle: handle }
    groups = []
    for i = 1 to 32 step 4
        groups.Push(UCase(Mid(invite, i, 4)))
    end for
    m.top.httpCode = groups.Join("-")
    m.top.status = "http_setup"
    waitClock = CreateObject("roTimespan")
    nextAttempt = 0
    while not m.top.cancel and waitClock.TotalMilliseconds() < 300000
        if waitClock.TotalMilliseconds() >= nextAttempt then
            pairingClock.Mark()
            reply = NxPreviewRequest(origin, "/api/v1/pairing/requests", "", body)
            if reply.code <> 401 and reply.code <> 429 then
                m.top.httpCode = ""
                if reply.code = 201 then m.top.status = "verifying"
                return reply
            end if
            delayMs = 5000
            if reply.code = 429 then delayMs = 15000
            nextAttempt = waitClock.TotalMilliseconds() + delayMs
        end if
        Sleep(100)
    end while
    m.top.httpCode = ""
    if m.top.cancel then
        m.top.status = "cancelled"
    else
        m.top.status = "expired"
    end if
    return invalid
end function

function checkSyncServer(origin as String, hasPairing as Boolean) as String
    if NxNormalizeSyncOrigin(origin) <> origin then return "unavailable"
    reply = NxServerRequest("GET", origin + "/api/v1/status", { "Accept": "application/json" }, "", 5000, false, "common:/certs/ca-bundle.crt")
    if m.top.cancel then return "cancelled"
    if reply.code <> 200 then return "unavailable"
    id = NxSyncServerId(reply.json, Left(origin, 7) = "http://")
    if id = "" then return "unavailable"
    advertised = NxToStr(m.top.advertisedServerId)
    if advertised <> "" and id <> advertised then return "discovery_mismatch"
    if hasPairing then
        saved = NxSavedSyncLink()
        if saved = invalid or saved.serverId <> id then return "server_changed"
    else
        if type(reply.json.pairing) <> "roAssociativeArray" then return "unavailable"
        if reply.json.pairing.available <> true then return "server_not_ready"
    end if
    m.previewServerId = id
    return ""
end function

' Standalone resolves the selected server in LibraryTask before playback.
' The preview starts earlier, so run the same address check without a scan.
function NxPreviewResolveSource(sourceId as String) as Integer
    if sourceId = "" then return -1
    servers = ParseJson(NxPlexRegistry().Read("servers"))
    if type(servers) <> "roArray" then return -1
    enabled = []
    selected = -1
    for i = 0 to servers.Count() - 1
        selectedHere = NxToStr(servers[i].machineIdentifier) = sourceId
        if selectedHere then selected = i
        enabled.Push(selectedHere)
    end for
    if selected < 0 then return -1
    server = servers[selected]
    if Left(LCase(NxToStr(server.uri)), 8) <> "https://" then server.checked = false
    if NxPlexResolveSaved(servers, enabled) = invalid then return -1
    if Left(LCase(NxToStr(server.uri)), 8) <> "https://" or NxToStr(server.accessToken) = "" then return -1
    return selected
end function

function NxPreviewPairingSession(origin as String, code as String, accountProof as String, started as Object, clock as Object) as String
    base = "/api/v1/pairing/"
    userCode = NxToStr(started["userCode"])
    if m.top.cancel or not CreateObject("roRegex", "^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$", "").IsMatch(userCode) then
        NxPreviewRequest(origin, base + "cancel-authorization", code)
        if m.top.cancel then return "cancelled"
        return "unavailable"
    end if
    verified = NxPreviewRequest(origin, base + "proof-authorization", code + "." + accountProof, "{}", 30000)
    if verified.code <> 200 or type(verified.json) <> "roAssociativeArray" or verified.json.state <> "provider_verified" or m.top.cancel then
        NxPreviewRequest(origin, base + "cancel-authorization", code)
        if m.top.cancel then return "cancelled"
        if verified.code = 409 and type(verified.json) = "roAssociativeArray" and type(verified.json.error) = "roAssociativeArray" then
            if verified.json.error.code = "roku_approval_failed" then return "http_approval_failed"
        end if
        return "proof_failed"
    end if
    if m.previewHttpChannel <> invalid and verified.json.approved = true then
        return NxPreviewFinishPairing(origin, code, accountProof)
    end if
    m.top.userCode = userCode
    m.top.status = "approval"
    deadline = NxPreviewBoundSeconds(started["expiresIn"], 300, 300) * 1000
    interval = NxPreviewBoundSeconds(started["interval"], 5, 30)
    nextPoll = interval * 1000
    while not m.top.cancel and clock.TotalMilliseconds() < deadline
        if clock.TotalMilliseconds() >= nextPoll then
            polled = NxPreviewRequest(origin, base + "poll-authorization", code)
            if m.top.cancel then exit while
            if polled.code = 200 and type(polled.json) = "roAssociativeArray" then
                if polled.json.state = "approved" then return NxPreviewFinishPairing(origin, code, accountProof)
                if polled.json.state = "denied" then return "denied"
                interval = NxPreviewBoundSeconds(polled.json["interval"], interval, 30)
            else if polled.code = 429 then
                interval = NxPreviewBoundSeconds(interval + 5, interval, 30)
            else if polled.code = 404 or polled.code = 410 then
                return "expired"
            end if
            ' Leave room for the server's independent clock and request timing.
            nextPoll = clock.TotalMilliseconds() + interval * 1000 + 1000
        end if
        Sleep(100)
    end while
    NxPreviewRequest(origin, base + "cancel-authorization", code)
    if m.top.cancel then return "cancelled"
    return "expired"
end function

function NxPreviewFinishPairing(origin as String, code as String, proof as String) as String
    base = "/api/v1/pairing/"
    issued = NxPreviewRequest(origin, base + "token-managed-authorization", code)
    if issued.code = 201 and type(issued.json) = "roAssociativeArray" and not m.top.cancel then
        token = NxToStr(issued.json.token)
        key = NxToStr(issued.json.httpKey)
        ticket = NxToStr(issued.json.httpTicket)
        transportReady = m.previewHttpChannel = invalid or (NxRokuHttpHex(key, 64) and Len(ticket) >= 100)
        if transportReady and NxPreviewValidToken(token) and NxPreviewSaveToken(origin, m.top.providerServerId, token, m.previewServerId, key, ticket) then
            if m.previewHttpChannel <> invalid then m.previewHttpChannel = { key: key, handle: ticket }
            return NxPreviewUseGuide(origin, token, proof)
        end if
    end if
    ' A timeout may have hidden a successful issuance. Retire it by device code.
    recovered = NxPreviewRequest(origin, base + "recover-authorization", code)
    if recovered.code = 404 then
        stopped = NxPreviewRequest(origin, base + "cancel-authorization", code)
        if (stopped.code = 200 or stopped.code = 404) and issued.code <> 201 then
            if m.top.cancel then return "cancelled"
            return "issue_failed"
        end if
    end if
    if recovered.code <> 200 then return "cleanup_failed"
    if m.top.cancel then return "cancelled"
    return "issue_failed"
end function

function NxPreviewUseGuide(origin as String, token as String, proof as String) as String
    m.top.status = "guide"
    ' A freshly issued or still-valid saved grant can read the guide right away.
    ' Renew shortly after startup, or immediately if the server rejects it.
    renewalAt = CreateObject("roDateTime").AsSeconds() + 25
    verified = true
    lastExpiry = 0
    lastGuide = invalid
    clock = CreateObject("roTimespan")
    while not m.top.cancel
        currentSec = CreateObject("roDateTime").AsSeconds()
        if renewalAt <= currentSec then
            renewed = NxPreviewRequest(origin, "/api/v1/device/renew-authorization", token + "." + proof, "{}", 30000)
            if m.top.cancel then exit while
            if renewed.code = 401 or renewed.code = 409 then
                NxPreviewForgetToken()
                return "pair_again"
            end if
            if renewed.code = 403 then return "renewal_failed"
            if renewed.code = 200 and type(renewed.json) = "roAssociativeArray" and NxIsNumber(renewed.json.validUntil) then
                verified = true
                renewalAt = renewed.json.validUntil - 45
                if renewalAt < currentSec + 5 then renewalAt = currentSec + 5
            end if
        end if
        snapshot = { code: 503 }
        if verified then snapshot = NxPreviewReadWindow(origin, token, clock, lastGuide)
        if m.top.cancel then exit while
        refreshSec = 5
        if snapshot.code = 200 then
            m.top.guideNotice = ""
            guide = snapshot.guide
            lastGuide = guide
            lastExpiry = guide.validUntil
            m.top.airingCount = guide.airingCount
            m.top.sharedGuide = guide
            m.top.status = "guide"
            refreshSec = guide.validUntil - CreateObject("roDateTime").AsSeconds() - 10
            if refreshSec > 25 then refreshSec = 25
            if refreshSec < 1 then refreshSec = 1
        else if snapshot.code = 401 or snapshot.code = 403 then
            m.top.guideNotice = "Checking access to the shared guide…"
            renewalAt = 0
            verified = false
            lastGuide = invalid
            m.top.sharedGuide = {}
            m.top.status = "guide_locked"
            refreshSec = 1
        else
            if snapshot.code = 422 then return "guide_failed"
            if snapshot.resetWindow = true then lastGuide = invalid
            notice = "Shared guide unavailable. Retrying…"
            if snapshot.code = 409 or snapshot.resetWindow = true then notice = "Waiting for the updated shared guide…"
            if not verified or snapshot.problem = "guide_verification_pending" then notice = "Checking Plex access…"
            if snapshot.code = 429 or snapshot.problem = "guide_busy" then notice = "Server Sync is busy. Retrying…"
            if snapshot.code = 429 then refreshSec = 11 + Rnd(5)
            if snapshot.code < 0 then notice = "Reconnecting to the shared guide…"
            m.top.guideNotice = notice
            if lastExpiry <= CreateObject("roDateTime").AsSeconds() then m.top.status = "guide_waiting"
        end if
        refreshAt = clock.TotalMilliseconds() + refreshSec * 1000
        while not m.top.cancel and clock.TotalMilliseconds() < refreshAt
            Sleep(100)
        end while
    end while
    if m.top.disconnect then return NxPreviewDisconnect(origin, token)
    return "closed"
end function

function NxPreviewDisconnect(origin as String, token as String) as String
    revocation = NxPreviewRequest(origin, "/api/v1/device/revoke-authorization", token)
    NxPreviewForgetToken()
    if revocation.code <> 200 and revocation.code <> 401 then return "cleanup_failed"
    return "disconnected"
end function

function NxPreviewReadWindow(origin as String, token as String, clock as Object, previous = invalid as Dynamic) as Object
    fromSec = CreateObject("roDateTime").AsSeconds()
    query = { "fromSec": fromSec, "toSec": fromSec + 9000, "allChannels": true }
    ' Keep the window stable across polls while its upcoming programs still cover
    ' the guide. An older backend omits a cache tag and gets the original query.
    if previous <> invalid and previous.cacheTag <> invalid then
        if fromSec >= previous.fromSec and fromSec < previous.fromSec + 1800 then
            ' Dot assignment lowercases JSON keys. The guide API matches case.
            query["fromSec"] = previous.fromSec
            query["toSec"] = previous.fromSec + 9000
            query["ifCacheTag"] = previous.cacheTag
        end if
    end if
    result = { channels: [], bundles: [], enabledBundles: [], validUntil: 0, airingCount: 0, fromSec: query.fromSec }
    channels = {}
    bundles = {}
    cursors = {}
    generation = ""
    revision = ""
    deadline = clock.TotalMilliseconds() + 45000
    while true
        if m.top.cancel or clock.TotalMilliseconds() >= deadline then return { code: 503 }
        if result.validUntil > 0 and result.validUntil <= CreateObject("roDateTime").AsSeconds() then return { code: 503 }
        body = FormatJson(query)
        response = NxPreviewRequest(origin, "/api/v1/guide", token, body)
        ' A browser can be reading the index when this page arrives. Retain
        ' the same cursor for a short, bounded retry rather than start over.
        for attempt = 1 to 2
            if response.code <> 503 or type(response.json) <> "roAssociativeArray" then exit for
            problem = response.json.error
            if type(problem) <> "roAssociativeArray" or problem.code <> "guide_busy" then exit for
            if clock.TotalMilliseconds() + 1500 >= deadline then exit for
            Sleep(750 + Rnd(500))
            if m.top.cancel then return { code: 503 }
            if result.validUntil > 0 and result.validUntil <= CreateObject("roDateTime").AsSeconds() then return { code: 503 }
            response = NxPreviewRequest(origin, "/api/v1/guide", token, body)
        end for
        if response.code <> 200 then
            errorCode = ""
            if type(response.json) = "roAssociativeArray" and type(response.json.error) = "roAssociativeArray" then
                errorCode = NxToStr(response.json.error.code)
            end if
            ' A new schedule can drop the old day's window at midnight.
            resetWindow = response.code = 503 and query.DoesExist("ifCacheTag") and errorCode = "guide_unavailable"
            return { code: response.code, problem: errorCode, resetWindow: resetWindow }
        end if
        page = response.json
        if type(page) <> "roAssociativeArray" then return { code: 422 }
        if page.fromSec <> query.fromSec or page.toSec <> query.toSec then return { code: 422 }
        if page.unchanged = true then
            if not query.DoesExist("ifCacheTag") then return { code: 422 }
            if page.cacheTag <> previous.cacheTag or page.generation <> previous.generation or page.configRevision <> previous.revision then return { code: 422 }
            if not NxSharedGuideValidity(page) then return { code: 422 }
            if page.validUntil <= CreateObject("roDateTime").AsSeconds() then return { code: 503 }
            previous.validUntil = page.validUntil
            return { code: 200, guide: previous }
        end if
        if generation = "" then
            generation = NxToStr(page.generation)
            revision = NxToStr(page.configRevision)
            if generation = "" or revision = "" then return { code: 422 }
            if page.cacheTag <> invalid then
                if not CreateObject("roRegex", "^[A-Za-z0-9_-]{43}$", "").IsMatch(NxToStr(page.cacheTag)) then return { code: 422 }
                result.cacheTag = page.cacheTag
                result.generation = generation
                result.revision = revision
            end if
        else if page.generation <> generation or page.configRevision <> revision then
            return { code: 409 }
        end if
        if not NxSharedGuide(page, m.top.providerServerId, m.previewServerIndex, result, channels, bundles) then return { code: 422 }
        if not page.DoesExist("nextCursor") then return { code: 422 }
        if page.nextCursor = invalid then
            if result.validUntil <= CreateObject("roDateTime").AsSeconds() then return { code: 503 }
            return { code: 200, guide: result }
        end if
        cursor = NxToStr(page.nextCursor)
        if not CreateObject("roRegex", "^[1-9][0-9]{0,5}[.][A-Za-z0-9_-]{43}$", "").IsMatch(cursor) then return { code: 422 }
        if cursors.DoesExist(cursor) then return { code: 422 }
        cursors[cursor] = true
        query.Delete("ifCacheTag")
        query["cursor"] = cursor
    end while
end function

function NxPreviewBoundSeconds(value as Dynamic, fallback as Integer, maximum as Integer) as Integer
    if type(value) <> "Integer" and type(value) <> "roInt" then return fallback
    if value < 1 then return fallback
    if value > maximum then return maximum
    return value
end function

function NxPreviewRequest(origin as String, path as String, credential = "" as String, body = "{}" as String, timeoutMs = 5000 as Integer) as Object
    if m.previewHttpChannel <> invalid then return NxRokuHttpRequest(origin, m.previewServerId, m.previewHttpChannel, path, credential, body, timeoutMs)
    headers = { "Content-Type": "application/json" }
    if credential <> "" then headers["Authorization"] = "Bearer " + credential
    return NxServerRequest("POST", origin + path, headers, body, timeoutMs, false, m.previewCertificates)
end function
