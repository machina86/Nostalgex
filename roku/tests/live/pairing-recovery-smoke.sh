#!/bin/bash
# Run the real recovery dialog handlers with stand-ins for Roku's system dialogs.
set -euo pipefail
cd "$(dirname "$0")/../.."
brs=${BRS:-$(npx -y -p @rokucommunity/brs@0.47.6 -c 'command -v brs')}
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir "$fixture/components"
for name in StandardMessageDialog StandardKeyboardDialog; do
    cat >"$fixture/components/$name.xml" <<EOF
<component name="$name" extends="Node"><interface>
  <field id="title" type="string"/><field id="message" type="array"/><field id="buttons" type="array"/>
  <field id="buttonSelected" type="integer"/><field id="wasClosed" type="boolean"/>
  <field id="close" type="boolean"/><field id="text" type="string"/>
</interface></component>
EOF
done
sed 's/extends="Task"/extends="Node"/; /<script /d; /<interface>/a\
  <field id="control" type="string"/>
' \
    components/PairingPreviewTask.xml >"$fixture/components/PairingPreviewTask.xml"
cat >"$fixture/main.brs" <<'EOF'
sub Main()
    m.top = { dialog: invalid, SetFocus: function(focus as Boolean) as Boolean
        return focus
    end function }
    m.pairingManual = true
    m.pairingPreviewOrigin = "https://previous.example.test"
    m.pairingPreviewSource = "plex-source"
    NxPreviewSaveToken(m.pairingPreviewOrigin, m.pairingPreviewSource, "nx_device_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "old-id")
    m.pairingPreviewMessage = "The saved server is unreachable."
    showPairingPreviewResult()
    chooseRecoveryButton(0)
    checkRecovery(m.pairingPreviewTask.origin = m.pairingPreviewOrigin and NxSavedSyncOrigin() = m.pairingPreviewOrigin, "retry uses saved server")

    m.pairingPreviewTask.status = "guide_waiting"
    onPairingPreviewStatus()
    chooseRecoveryButton(1)
    checkRecovery(m.pairingSwitchBrowsing = true and m.syncDiscoveryTask.discover, "waiting screen opens discovery")
    m.pairingPreviewTask.status = "server_changed"
    onPairingPreviewStatus()
    checkRecovery(m.pairingSwitchBrowsing = true and m.syncDiscoveryTask <> invalid, "failed old task leaves picker open")
    chooseRecoveryButton(1)
    checkRecovery(m.pairingPreviewDialog.buttons[0] = "CONNECT AGAIN" and NxSavedSyncOrigin() = m.pairingPreviewOrigin, "cancel keeps pairing and returns to recovery")

    chooseRecoveryButton(1)
    chooseRecoveryButton(0)
    m.pairingPreviewDialog.text = m.pairingPreviewOrigin
    m.pairingPreviewDialog.buttonSelected = 0
    onSyncAddress()
    m.syncAddressTask.addressResult = { origin: m.pairingPreviewOrigin, id: "replacement-id" }
    onSyncAddressResult()
    checkRecovery(NxSavedSyncOrigin() = m.pairingPreviewOrigin, "manual entry keeps the link until confirmation")
    chooseRecoveryButton(0)
    checkRecovery(NxSavedSyncOrigin() = "" and m.pairingPreviewTask.origin = m.pairingPreviewOrigin, "same address can be paired again")

    m.pairingPreviewTask.status = "guide_waiting"
    onPairingPreviewStatus()
    chooseRecoveryButton(1)
    m.syncDiscoveryTask.discovered = [{ name: "New server", id: "new-id", origin: "https://new.example.test", ready: true }]
    onSyncDiscovery()
    chooseRecoveryButton(0)
    previousTask = m.pairingPreviewTask
    chooseRecoveryButton(0)
    checkRecovery(previousTask.cancel and m.pairingPreviewTask.cancel and m.pairingSwitchTarget <> invalid, "switch waits for old task to stop")
    previousTask.status = "closed"
    onPairingPreviewStatus()
    checkRecovery(m.pairingPreviewTask.origin = "https://new.example.test" and m.pairingPreviewTask.advertisedServerId = "new-id", "discovery starts the selected server")

    NxPreviewSaveToken(m.pairingPreviewOrigin, m.pairingPreviewSource, "nx_device_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "new-id")
    m.pairingPreviewTask.status = "unavailable"
    onPairingPreviewStatus()
    chooseRecoveryButton(2)
    checkRecovery(NxSavedSyncOrigin() = "" and GetGlobalAA().continuedStandalone = true, "standalone clears offline pairing and resumes signed-in setup")
    print "PAIRING RECOVERY SMOKE PASSED"
end sub

sub chooseRecoveryButton(index as Integer)
    m.pairingPreviewDialog.buttonSelected = index
    onPairingPreviewButton()
end sub

sub checkRecovery(condition as Boolean, description as String)
    if condition then return
    print "PAIRING RECOVERY FAILED: "; description
    stop
end sub

sub afterSignIn()
    GetGlobalAA().continuedStandalone = true
end sub

function NxServerSyncRegistry() as Object
    return {
        Read: function(key as String) as String
            return NxToStr(GetGlobalAA().syncFixture[key])
        end function
        Write: function(key as String, value as String) as Boolean
            if GetGlobalAA().syncFixture = invalid then GetGlobalAA().syncFixture = {}
            GetGlobalAA().syncFixture[key] = value
            return true
        end function
        Delete: function(key as String) as Boolean
            GetGlobalAA().syncFixture.Delete(key)
            return true
        end function
        Flush: function() as Boolean
            return true
        end function }
end function
EOF

# The interpreter reports missing observer hosts when calling handlers directly.
"$brs" --root "$fixture" source/util/Values.brs source/guide/SharedGuide.brs \
    components/PairingPreviewScene.brs "$fixture/main.brs" >"$fixture/result" 2>&1 || {
    grep -v 'no active host node' "$fixture/result"
    exit 1
}
grep -v 'no active host node' "$fixture/result"
grep -qx 'PAIRING RECOVERY SMOKE PASSED' "$fixture/result"
! grep -q 'PAIRING RECOVERY FAILED' "$fixture/result"
