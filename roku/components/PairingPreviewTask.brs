' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
' The preview pairs, reads the live guide briefly, then retires its test device.
' Credentials stay on the Task thread and never go into SceneGraph fields.
sub init()
    m.top.functionName = "runPairingPreview"
end sub

sub runPairingPreview()
    origin = m.top.origin
    if not CreateObject("roRegex", "^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?$", "").IsMatch(origin) then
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
    base = "/api/v1/pairing/"
    startBody = FormatJson({ "label": "Roku pairing preview", "providerServerId": m.top.providerServerId })
    clock = CreateObject("roTimespan")
    started = NxPreviewRequest(origin, base + "requests", "", startBody)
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
        return "proof_failed"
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
                if polled.json.state = "approved" then return NxPreviewFinishPairing(origin, code, accountProof, clock, deadline)
                if polled.json.state = "denied" then return "denied"
                interval = NxPreviewBoundSeconds(polled.json["interval"], interval, 30)
            else if polled.code = 429 then
                interval = NxPreviewBoundSeconds(interval + 5, interval, 30)
            else if polled.code = 404 or polled.code = 410 then
                return "expired"
            end if
            nextPoll = clock.TotalMilliseconds() + interval * 1000
        end if
        Sleep(100)
    end while
    NxPreviewRequest(origin, base + "cancel-authorization", code)
    if m.top.cancel then return "cancelled"
    return "expired"
end function

function NxPreviewFinishPairing(origin as String, code as String, proof as String, clock as Object, deadline as Integer) as String
    base = "/api/v1/pairing/"
    issued = NxPreviewRequest(origin, base + "token-authorization", code)
    outcome = "issue_failed"
    if issued.code = 201 and type(issued.json) = "roAssociativeArray" and not m.top.cancel then
        token = NxToStr(issued.json.token)
        if CreateObject("roRegex", "^nx_device_[A-Za-z0-9_-]{43}$", "").IsMatch(token) then
            renewed = NxPreviewRequest(origin, "/api/v1/device/renew-authorization", token + "." + proof, "{}", 30000)
            outcome = "renewal_failed"
            if renewed.code = 200 and type(renewed.json) = "roAssociativeArray" and renewed.json["validUntil"] <> invalid and not m.top.cancel then
                ' Leave time for recovery before the pairing receipt expires.
                outcome = NxPreviewBrowseGuide(origin, token, clock, deadline - 15000)
            end if
        end if
    end if
    ' A timeout may have hidden a successful issuance. Retire it by device code.
    recovered = NxPreviewRequest(origin, base + "recover-authorization", code)
    if recovered.code = 404 then
        stopped = NxPreviewRequest(origin, base + "cancel-authorization", code)
        if (stopped.code = 200 or stopped.code = 404) and issued.code <> 201 then
            if m.top.cancel then return "cancelled"
            return outcome
        end if
    end if
    if recovered.code <> 200 then return "cleanup_failed"
    if m.top.cancel and m.top.airingCount = 0 then return "cancelled"
    return outcome
end function

function NxPreviewBrowseGuide(origin as String, token as String, clock as Object, deadline as Integer) as String
    m.top.status = "guide"
    startedAt = clock.TotalMilliseconds()
    if deadline > startedAt + 90000 then deadline = startedAt + 90000
    while not m.top.cancel
        fromSec = CreateObject("roDateTime").AsSeconds()
        body = FormatJson({ "fromSec": fromSec, "toSec": fromSec + 1800 })
        response = NxPreviewRequest(origin, "/api/v1/guide", token, body)
        if m.top.cancel then exit while
        if response.code <> 200 then return "guide_failed"
        guide = NxSharedGuide(response.json, m.top.providerServerId, m.previewServerIndex)
        if guide = invalid then return "guide_failed"
        if guide.airingCount = 0 then return "guide_empty"
        m.top.airingCount = guide.airingCount
        if clock.TotalMilliseconds() >= deadline then exit while
        m.top.sharedGuide = guide
        refreshSec = guide.validUntil - response.json.serverTimeSec - 10
        if refreshSec > 25 then refreshSec = 25
        if refreshSec < 1 then refreshSec = 1
        refreshAt = clock.TotalMilliseconds() + refreshSec * 1000
        while not m.top.cancel and clock.TotalMilliseconds() < deadline and clock.TotalMilliseconds() < refreshAt
            Sleep(100)
        end while
        if clock.TotalMilliseconds() >= deadline then exit while
    end while
    return "verified"
end function

function NxPreviewBoundSeconds(value as Dynamic, fallback as Integer, maximum as Integer) as Integer
    if type(value) <> "Integer" and type(value) <> "roInt" then return fallback
    if value < 1 then return fallback
    if value > maximum then return maximum
    return value
end function

function NxPreviewRequest(origin as String, path as String, credential = "" as String, body = "{}" as String, timeoutMs = 5000 as Integer) as Object
    headers = { "Content-Type": "application/json" }
    if credential <> "" then headers["Authorization"] = "Bearer " + credential
    return NxServerRequest("POST", origin + path, headers, body, timeoutMs, false, m.previewCertificates)
end function
