' Eufy Cam Viewer for Roku: the screen, launch params and deep links.
' Launch params (ECP /launch/dev?...):
'   bridgeUrl, token        settings from the bridge's `npm run roku:setup`
'   contentId=camera.x      open that camera live (a ring, from the bridge)
' The same params while the channel runs arrive as roInput events.
sub Main(args as dynamic)
    screen = CreateObject("roSGScreen")
    port = CreateObject("roMessagePort")
    screen.setMessagePort(port)
    input = CreateObject("roInput")
    input.setMessagePort(port)
    scene = screen.CreateScene("MainScene")
    screen.show()
    if type(args) = "roAssociativeArray" then scene.launchArgs = args
    while true
        msg = wait(0, port)
        t = type(msg)
        if t = "roSGScreenEvent"
            if msg.isScreenClosed() then return
        else if t = "roInputEvent"
            if msg.isInput() then scene.inputArgs = msg.getInfo()
        end if
    end while
end sub
