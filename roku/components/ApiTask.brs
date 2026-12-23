sub init()
    m.top.functionName = "go"
end sub

sub go()
    xfer = CreateObject("roUrlTransfer")
    port = CreateObject("roMessagePort")
    xfer.SetMessagePort(port)
    xfer.SetUrl(m.top.url)
    xfer.RetainBodyOnError(true)
    if LCase(Left(m.top.url, 8)) = "https://"
        xfer.SetCertificatesFile("common:/certs/ca-bundle.crt")
        xfer.InitClientCertificates()
    end if
    if m.top.method = "POST"
        xfer.AddHeader("Content-Type", "text/plain")
        started = xfer.AsyncPostFromString(m.top.body)
    else
        started = xfer.AsyncGetToString()
    end if
    code = -1
    body = ""
    if started
        msg = wait(m.top.timeoutMs, port)
        if type(msg) = "roUrlEvent"
            code = msg.GetResponseCode()
            body = msg.GetString()
        else
            xfer.AsyncCancel()
        end if
    end if
    m.top.status = code
    m.top.response = body
    m.top.done = true
end sub
