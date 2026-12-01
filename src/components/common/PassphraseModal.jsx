import React, { useEffect, useState } from 'react';
import { Button, Checkbox, FormControlLabel, TextField, Typography } from '@mui/material';
import GeneralModal from './GeneralModal';

// Must match MIN_PASSPHRASE_LENGTH in backend/crypto/envelope.js.
export const MIN_PASSPHRASE_LENGTH = 8;

const textFieldSx = {
    '& .MuiOutlinedInput-root': {
        color: 'var(--text-primary)',
        backgroundColor: 'var(--bg-primary)',
        '& .MuiOutlinedInput-notchedOutline': {
            borderColor: 'var(--border-secondary)',
        },
    },
    '& .MuiInputLabel-root': {
        color: 'var(--text-primary)',
    },
};

// Asks for the passphrase of an encrypted export.
//   mode 'create': exporting. Typed twice, minimum length enforced. The
//                  "Encrypt" box can be unticked to export unencrypted for
//                  phones on an app version without decryption.
//                  onSubmit receives { passphrase } (null = unencrypted).
//   mode 'enter':  importing. Typed once; `wrong` shows a retry message.
//                  onSubmit receives the passphrase string.
// The value goes straight to onSubmit and is never stored.
const PassphraseModal = ({ isOpen, mode, wrong, onSubmit, onCancel, t }) => {
    const [passphrase, setPassphrase] = useState('');
    const [confirm, setConfirm] = useState('');
    const [encrypt, setEncrypt] = useState(true);

    useEffect(() => {
        if (isOpen) {
            setPassphrase('');
            setConfirm('');
            setEncrypt(true);
        }
    }, [isOpen, wrong]);

    const isCreate = mode === 'create';
    const askForPassphrase = !isCreate || encrypt;
    const tooShort = isCreate && [...passphrase].length < MIN_PASSPHRASE_LENGTH;
    const mismatch = isCreate && confirm.length > 0 && confirm !== passphrase;
    const canSubmit = !askForPassphrase
        || (passphrase.length > 0 && !tooShort && (!isCreate || confirm === passphrase));

    const handleSubmit = (e) => {
        e.preventDefault();
        if (!canSubmit) return;
        if (!isCreate) onSubmit(passphrase);
        else onSubmit({ passphrase: encrypt ? passphrase : null });
    };

    return (
        <GeneralModal
            isOpen={isOpen}
            onRequestClose={onCancel}
            title={isCreate ? t('export passphrase title') : t('import passphrase title')}
            style={{ maxHeight: '60%', minWidth: '26rem' }}
            // Opened from inside the export/sharing modals (z-50), so it
            // must stack above them.
            overlayZIndex={60}
        >
            <form className='flex flex-col gap-4' onSubmit={handleSubmit}>
                {isCreate && (
                    <FormControlLabel
                        control={<Checkbox checked={encrypt} onChange={(e) => setEncrypt(e.target.checked)} />}
                        label={t('encrypt export')}
                        sx={{ color: 'var(--text-primary)' }}
                    />
                )}
                <Typography sx={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                    {!isCreate
                        ? t('import passphrase description')
                        : encrypt ? t('export passphrase description') : t('unencrypted export warning')}
                </Typography>
                {askForPassphrase && (
                <TextField
                    type='password'
                    label={t('passphrase')}
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                    autoFocus
                    fullWidth
                    autoComplete='off'
                    sx={textFieldSx}
                    error={!isCreate && wrong}
                    helperText={
                        !isCreate && wrong
                            ? t('wrong passphrase')
                            : isCreate && passphrase.length > 0 && tooShort
                                ? t('passphrase too short').replace('{n}', String(MIN_PASSPHRASE_LENGTH))
                                : ' '
                    }
                />
                )}
                {isCreate && encrypt && (
                    <TextField
                        type='password'
                        label={t('confirm passphrase')}
                        value={confirm}
                        onChange={(e) => setConfirm(e.target.value)}
                        fullWidth
                        autoComplete='off'
                        sx={textFieldSx}
                        error={mismatch}
                        helperText={mismatch ? t('passphrases do not match') : ' '}
                    />
                )}
                <div className='flex justify-end gap-2'>
                    <Button variant='outlined' onClick={onCancel} sx={{ color: 'var(--text-primary)' }}>
                        {t('cancel')}
                    </Button>
                    <Button
                        type='submit'
                        variant='contained'
                        disabled={!canSubmit}
                        sx={{ backgroundColor: 'var(--border-primary)', color: '#fff' }}
                    >
                        {t('continue')}
                    </Button>
                </div>
            </form>
        </GeneralModal>
    );
};

export default PassphraseModal;
