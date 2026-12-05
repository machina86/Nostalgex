' Synthetic, isolated Roku transfer check. Use the same transfer wrapper as
' the app. This entry point never reads account or registry credentials.
sub Main()
    origin = NxToStr(ReadAsciiFile("pkg:/data/sync-transfer-origin.txt")).Trim()
    originPattern = CreateObject("roRegex", "^https://[a-z0-9.-]+(:[0-9]{1,5})?$", "i")
    if not originPattern.IsMatch(origin) then
        print "TRANSFER FIXTURE INVALID ORIGIN"
        return
    end if

    headers = {
        "Content-Type": "application/json"
        "Authorization": "Bearer nx-transfer-fixture-bearer"
        "X-Plex-Token": "nx-transfer-fixture-plex"
    }
    ' Quoted keys keep the API field's casing on Roku OS.
    body = FormatJson({ "accountToken": "nx-transfer-fixture-proof" })
    certificates = "common:/certs/ca-bundle.crt"
    if ReadAsciiFile("pkg:/data/sync-transfer-ca.pem") <> "" then certificates = "pkg:/data/sync-transfer-ca.pem"
    direct = NxServerRequest("POST", origin + "/probe/direct", headers, body, 5000, false, certificates)
    if direct.code <> 200 or not NxTransferFixtureObservation(direct.json) then
        print "TRANSFER FIXTURE CONTROL FAILED "; direct.code
        return
    end if
    if direct.json.authorization <> true or direct.json.plexHeader <> true or direct.json.plexBody <> true then
        print "TRANSFER FIXTURE CONTROL MISSING MARKERS authorization="; direct.json.authorization; " plexHeader="; direct.json.plexHeader; " plexBody="; direct.json.plexBody
        return
    end if

    for each probe in ["same-307", "same-308", "cross-307", "cross-308", "down-307", "down-308"]
        result = NxServerRequest("POST", origin + "/probe/" + probe, headers, body, 5000, false, certificates)
        if result.code = 307 or result.code = 308 then
            print "TRANSFER "; probe; ": REDIRECT RETURNED "; result.code
        else if result.code = 200 and NxTransferFixtureObservation(result.json) then
            print "TRANSFER "; probe; ": FOLLOWED authorization="; result.json.authorization; " plexHeader="; result.json.plexHeader; " plexBody="; result.json.plexBody
        else
            print "TRANSFER "; probe; ": INCONCLUSIVE "; result.code
        end if
    end for
    print "TRANSFER FIXTURE DONE"
    NxTransferFixtureAuthorization(origin, certificates)
    NxTransferFixturePairing(origin, certificates)
end sub

sub NxTransferFixturePairing(origin as String, certificates as String)
    startBody = FormatJson({ "label": "Roku pairing fixture", "providerServerId": "fixture-plex" })
    started = NxFixturePairingRequest(origin, "requests", "", certificates, startBody)
    if started.code <> 201 or type(started.json) <> "roAssociativeArray" then
        print "PAIRING BEGIN FAILED "; started.code
        return
    end if
    code = NxToStr(started.json["deviceCode"])
    codePattern = CreateObject("roRegex", "^[A-Za-z0-9_-]{43}$", "")
    if not codePattern.IsMatch(code) then
        print "PAIRING BEGIN FAILED invalid device code"
        return
    end if
    print "PAIRING BEGIN PASSED"

    pending = NxFixturePairingRequest(origin, "poll-authorization", code, certificates)
    if not NxFixturePairingState(pending, "pending", 200) then
        print "PAIRING PENDING FAILED "; pending.code
        return
    end if
    print "PAIRING PENDING PASSED"

    proof = NxFixturePairingRequest(origin, "proof-authorization", code + ".nx-transfer-fixture-authorization-proof", certificates)
    if not NxFixturePairingState(proof, "provider_verified", 200) then
        print "PAIRING PROOF FAILED "; proof.code
        return
    end if
    print "PAIRING PROOF PASSED"

    ' Honor the initial five-second fixture poll interval.
    Sleep(5100)
    approved = NxFixturePairingRequest(origin, "poll-authorization", code, certificates)
    if not NxFixturePairingState(approved, "approved", 200) then
        print "PAIRING APPROVAL FAILED "; approved.code
        return
    end if
    print "PAIRING APPROVAL PASSED"

    issued = NxFixturePairingRequest(origin, "token-authorization", code, certificates)
    tokenPattern = CreateObject("roRegex", "^nx_device_[A-Za-z0-9_-]{43}$", "")
    if issued.code <> 201 or type(issued.json) <> "roAssociativeArray" or not tokenPattern.IsMatch(NxToStr(issued.json.token)) then
        print "PAIRING ISSUE FAILED "; issued.code
        return
    end if
    print "PAIRING ISSUE PASSED"

    token = NxToStr(issued.json.token)
    rejected = NxFixtureRenewalRequest(origin, token + ".fixture-rejected-proof", certificates)
    if rejected.code <> 403 then
        print "RENEWAL WRONG PROOF FAILED "; rejected.code
        return
    end if
    print "RENEWAL WRONG PROOF PASSED"
    renewalCredential = token + ".nx-transfer-fixture-authorization-proof"
    renewed = NxFixtureRenewalRequest(origin, renewalCredential, certificates)
    if renewed.code <> 200 or type(renewed.json) <> "roAssociativeArray" or renewed.json["validUntil"] = invalid then
        print "RENEWAL REFRESH FAILED "; renewed.code
        return
    end if
    retry = NxFixtureRenewalRequest(origin, renewalCredential, certificates)
    if retry.code <> 200 or type(retry.json) <> "roAssociativeArray" or retry.json["validUntil"] <> renewed.json["validUntil"] then
        print "RENEWAL RETRY FAILED "; retry.code
        return
    end if
    print "RENEWAL REFRESH PASSED"
    print "RENEWAL RETRY PASSED"

    recovered = NxFixturePairingRequest(origin, "recover-authorization", code, certificates)
    if not NxFixturePairingState(recovered, "recovered", 200) then
        print "PAIRING RECOVERY FAILED "; recovered.code
        return
    end if
    print "PAIRING RECOVERY PASSED"
    revoked = NxFixtureRenewalRequest(origin, renewalCredential, certificates)
    if revoked.code <> 401 then
        print "RENEWAL REVOKED TOKEN FAILED "; revoked.code
        return
    end if
    print "RENEWAL REVOKED TOKEN PASSED"
    print "RENEWAL FIXTURE DONE"

    second = NxFixturePairingRequest(origin, "requests", "", certificates, startBody)
    if second.code <> 201 or type(second.json) <> "roAssociativeArray" then
        print "PAIRING CANCEL SETUP FAILED "; second.code
        return
    end if
    code = NxToStr(second.json["deviceCode"])
    if not codePattern.IsMatch(code) then
        print "PAIRING CANCEL SETUP FAILED invalid device code"
        return
    end if
    cancelled = NxFixturePairingRequest(origin, "cancel-authorization", code, certificates)
    afterCancel = NxFixturePairingRequest(origin, "poll-authorization", code, certificates)
    if not NxFixturePairingState(cancelled, "cancelled", 200) or afterCancel.code <> 404 then
        print "PAIRING CANCEL FAILED "; cancelled.code; " "; afterCancel.code
        return
    end if
    print "PAIRING CANCEL PASSED"
    print "PAIRING FIXTURE DONE"
end sub

function NxFixtureRenewalRequest(origin as String, credential as String, certificates as String) as Object
    headers = { "Content-Type": "application/json", "Authorization": "Bearer " + credential }
    return NxServerRequest("POST", origin + "/api/v1/device/renew-authorization", headers, "{}", 5000, false, certificates)
end function

function NxFixturePairingRequest(origin as String, operation as String, credential as String, certificates as String, body = "{}" as String) as Object
    headers = { "Content-Type": "application/json" }
    if credential <> "" then headers["Authorization"] = "Bearer " + credential
    return NxServerRequest("POST", origin + "/api/v1/pairing/" + operation, headers, body, 5000, false, certificates)
end function

function NxFixturePairingState(result as Object, state as String, status as Integer) as Boolean
    return result.code = status and type(result.json) = "roAssociativeArray" and result.json.state = state
end function

sub NxTransferFixtureAuthorization(origin as String, certificates as String)
    headers = {
        "Content-Type": "application/json"
        "Authorization": "Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.nx-transfer-fixture-authorization-proof"
    }
    body = FormatJson({ fixture: true })
    direct = NxServerRequest("POST", origin + "/auth/probe/direct", headers, body, 5000, false, certificates)
    if direct.code <> 200 or not NxTransferFixtureAuthorizationObservation(direct.json) then
        print "AUTH PROOF CONTROL FAILED "; direct.code
        return
    end if
    if direct.json.authorization <> true or direct.json.method <> "POST" then
        print "AUTH PROOF CONTROL FAILED authorization="; direct.json.authorization; " method="; direct.json.method
        return
    end if
    print "AUTH PROOF CONTROL PASSED"

    proof = NxServerRequest("POST", origin + "/api/v1/pairing/proof-authorization", headers, "{}", 5000, false, certificates)
    if proof.code = 200 and type(proof.json) = "roAssociativeArray" and proof.json.state = "provider_verified" then
        print "AUTH PROOF ENDPOINT PASSED"
    else
        print "AUTH PROOF ENDPOINT FAILED "; proof.code
    end if

    targets = ["same", "cross", "down", "via-cross", "via-down"]
    if direct.json.alternateHostname = true then
        targets.Push("hostname")
        targets.Push("via-hostname")
    end if
    for each target in targets
        for each status in ["301", "302", "303", "307", "308"]
            probe = target + "-" + status
            result = NxServerRequest("POST", origin + "/auth/probe/" + probe, headers, body, 5000, false, certificates)
            if result.code = Val(status) then
                print "AUTH PROOF "; probe; ": REDIRECT RETURNED "; result.code
            else if result.code = 200 and NxTransferFixtureAuthorizationObservation(result.json) then
                print "AUTH PROOF "; probe; ": FOLLOWED authorization="; result.json.authorization; " method="; result.json.method
            else
                print "AUTH PROOF "; probe; ": INCONCLUSIVE "; result.code
            end if
        end for
    end for
    print "AUTH PROOF FIXTURE DONE"
end sub

function NxTransferFixtureAuthorizationObservation(value as Dynamic) as Boolean
    if type(value) <> "roAssociativeArray" then return false
    kind = type(value["authorization"])
    return (kind = "Boolean" or kind = "roBoolean") and (value["method"] = "POST" or value["method"] = "GET" or value["method"] = "other")
end function

function NxTransferFixtureObservation(value as Dynamic) as Boolean
    if type(value) <> "roAssociativeArray" then return false
    for each field in ["authorization", "plexHeader", "plexBody"]
        kind = type(value[field])
        if kind <> "Boolean" and kind <> "roBoolean" then return false
    end for
    return true
end function
