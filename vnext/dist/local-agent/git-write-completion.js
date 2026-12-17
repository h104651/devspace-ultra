"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.exchangeGitWriteCompletion = exchangeGitWriteCompletion;
exports.exchangeGitNetworkCompletion = exchangeGitNetworkCompletion;
// Same immutable request, bounded retries. A different socket/session is not
// a retry; caller quarantines the local execution when completion is uncertain.
async function exchangeGitWriteCompletion(socket, request, allowed, timeoutMs = 5000) {
    for (let attempt = 0; attempt < 3; attempt++) {
        if (!allowed())
            throw new Error('GIT_WRITE_ACK_UNCERTAIN');
        const ack = await new Promise((resolve, reject) => {
            let timer;
            const cleanup = () => {
                if (timer)
                    clearTimeout(timer);
                socket.off('message', onMessage);
                socket.off('close', onClose);
            };
            const onClose = () => {
                cleanup();
                reject(new Error('GIT_WRITE_ACK_UNCERTAIN'));
            };
            const onMessage = (data) => {
                let msg;
                try {
                    msg = JSON.parse(data.toString());
                }
                catch {
                    return;
                }
                if (msg?.type !== 'GIT_WRITE_ACK' || msg.messageId !== request.messageId ||
                    msg.taskId !== request.taskId || msg.attemptId !== request.attemptId)
                    return;
                cleanup();
                resolve(msg);
            };
            socket.on('message', onMessage);
            socket.on('close', onClose);
            timer = setTimeout(() => { cleanup(); resolve(undefined); }, timeoutMs);
            try {
                if (!allowed()) {
                    onClose();
                    return;
                }
                socket.send(JSON.stringify(request));
            }
            catch {
                onClose();
            }
        });
        if (ack) {
            if (ack.ok !== true || !allowed())
                throw new Error('GIT_WRITE_ACK_DENIED');
            return;
        }
    }
    throw new Error('GIT_WRITE_ACK_UNCERTAIN');
}
async function exchangeGitNetworkCompletion(socket, request, allowed, timeoutMs = 5000) {
    for (let attempt = 0; attempt < 3; attempt++) {
        if (!allowed())
            throw new Error('GIT_NETWORK_ACK_UNCERTAIN');
        const ack = await new Promise((resolve, reject) => {
            let timer;
            const cleanup = () => {
                if (timer)
                    clearTimeout(timer);
                socket.off('message', onMessage);
                socket.off('close', onClose);
            };
            const onClose = () => {
                cleanup();
                reject(new Error('GIT_NETWORK_ACK_UNCERTAIN'));
            };
            const onMessage = (data) => {
                let msg;
                try {
                    msg = JSON.parse(data.toString());
                }
                catch {
                    return;
                }
                if (msg?.type !== 'GIT_NETWORK_ACK' || msg.messageId !== request.messageId ||
                    msg.taskId !== request.taskId || msg.attemptId !== request.attemptId)
                    return;
                cleanup();
                resolve(msg);
            };
            socket.on('message', onMessage);
            socket.on('close', onClose);
            timer = setTimeout(() => { cleanup(); resolve(undefined); }, timeoutMs);
            try {
                if (!allowed()) {
                    onClose();
                    return;
                }
                socket.send(JSON.stringify(request));
            }
            catch {
                onClose();
            }
        });
        if (ack) {
            if (ack.ok !== true || !allowed())
                throw new Error('GIT_NETWORK_ACK_DENIED');
            return;
        }
    }
    throw new Error('GIT_NETWORK_ACK_UNCERTAIN');
}
