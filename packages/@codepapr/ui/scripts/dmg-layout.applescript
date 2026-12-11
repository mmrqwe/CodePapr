on run argv
    set mountPath to item 1 of argv
    set appName to item 2 of argv
    set mountedFolder to (POSIX file mountPath) as alias
    with timeout of 10 seconds
        tell application "Finder"
            set installer to folder mountedFolder
            open installer
            tell container window of installer
                set current view to icon view
                set toolbar visible to false
                set statusbar visible to false
                set bounds to {10, 60, 670, 460}
                tell its icon view options
                    set arrangement to not arranged
                    set icon size to 128
                    set text size to 16
                end tell
            end tell
            tell installer
                set extension hidden of item appName to true
                update without registering applications
                -- Finder may reposition items on its first refresh.
                repeat 3 times
                    set position of item appName to {180, 170}
                    set position of item "Applications" to {480, 170}
                    delay 1
                    set appPoint to get position of item appName
                    set linkPoint to get position of item "Applications"
                    if appPoint is {180, 170} and linkPoint is {480, 170} then exit repeat
                end repeat
                set windowBox to get bounds of container window
                set iconPixels to get icon size of icon view options of container window
                close
                if appPoint is not {180, 170} or linkPoint is not {480, 170} then error "Unexpected icon positions"
                if (item 3 of windowBox) - (item 1 of windowBox) is not 660 then error "Unexpected window width"
                if (item 4 of windowBox) - (item 2 of windowBox) is not 400 then error "Unexpected window height"
                if iconPixels is not 128 then error "Unexpected icon size"
                return {windowBox, appPoint, linkPoint, iconPixels}
            end tell
        end tell
    end timeout
end run
