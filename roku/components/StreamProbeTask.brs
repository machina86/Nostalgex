' Copyright (c) 2026 nostalgex-roku contributors, MIT License.

sub init()
    m.top.functionName = "probe"
end sub

sub probe()
    if m.top.decision then
        s = NxStreamServer({ serverIndex: m.top.serverIndex })
        if s = invalid or NxServerKind(s) <> "plex" then
            m.top.code = 0
        else
            m.top.code = NxProbeFetch(m.top.url, NxPlexHeaders(NxToStr(s.accessToken))).code
        end if
        return
    end if
    m.top.code = NxProbeStream(m.top.url, m.top.serverIndex)
end sub
