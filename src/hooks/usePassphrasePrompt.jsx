import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AppContext } from '../store/app-context';
import PassphraseModal from '../components/common/PassphraseModal';

// Lets an async handler ask for an export passphrase and await it:
//   const choice = await askPassphrase('create');
//       // exporting: { passphrase } where null means "export unencrypted"
//   const passphrase = await askPassphrase('enter', true);
//       // importing, retry after a wrong one: the passphrase string
// Both resolve to null if the user cancels. Render `passphraseModal` in the
// component. The passphrase is only passed through, never kept.
export default function usePassphrasePrompt() {
    const { translate: t } = useContext(AppContext);
    const [state, setState] = useState({ open: false, mode: 'create', wrong: false });
    const resolver = useRef(null);

    const settle = useCallback((value) => {
        const resolve = resolver.current;
        resolver.current = null;
        setState((s) => ({ ...s, open: false }));
        if (resolve) resolve(value);
    }, []);

    useEffect(() => () => { if (resolver.current) resolver.current(null); }, []);

    const askPassphrase = useCallback((mode, wrong = false) => new Promise((resolve) => {
        if (resolver.current) resolver.current(null);
        resolver.current = resolve;
        setState({ open: true, mode, wrong });
    }), []);

    const passphraseModal = (
        <PassphraseModal
            isOpen={state.open}
            mode={state.mode}
            wrong={state.wrong}
            onSubmit={(value) => settle(value)}
            onCancel={() => settle(null)}
            t={t}
        />
    );

    return { askPassphrase, passphraseModal };
}
