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
    body = FormatJson({ accountToken: "nx-transfer-fixture-proof" })
    direct = NxServerRequest("POST", origin + "/probe/direct", headers, body, 5000)
    if direct.code <> 200 or not NxTransferFixtureObservation(direct.json) then
        print "TRANSFER FIXTURE CONTROL FAILED "; direct.code
        return
    end if
    if direct.json.authorization <> true or direct.json.plexHeader <> true or direct.json.plexBody <> true then
        print "TRANSFER FIXTURE CONTROL MISSING MARKERS"
        return
    end if

    for each probe in ["same-307", "same-308", "cross-307", "cross-308", "down-307", "down-308"]
        result = NxServerRequest("POST", origin + "/probe/" + probe, headers, body, 5000)
        if result.code = 307 or result.code = 308 then
            print "TRANSFER "; probe; ": REDIRECT RETURNED "; result.code
        else if result.code = 200 and NxTransferFixtureObservation(result.json) then
            print "TRANSFER "; probe; ": FOLLOWED authorization="; result.json.authorization; " plexHeader="; result.json.plexHeader; " plexBody="; result.json.plexBody
        else
            print "TRANSFER "; probe; ": INCONCLUSIVE "; result.code
        end if
    end for
    print "TRANSFER FIXTURE DONE"
end sub

function NxTransferFixtureObservation(value as Dynamic) as Boolean
    if type(value) <> "roAssociativeArray" then return false
    for each field in ["authorization", "plexHeader", "plexBody"]
        kind = type(value[field])
        if kind <> "Boolean" and kind <> "roBoolean" then return false
    end for
    return true
end function
