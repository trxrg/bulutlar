import React, { useContext, useState, useEffect } from 'react';
import FileUploadIcon from '@mui/icons-material/FileUpload';
import FileDownloadIcon from '@mui/icons-material/FileDownload';
import FolderZipIcon from '@mui/icons-material/FolderZip';
import DatasetIcon from '@mui/icons-material/Dataset';
import { Button, Typography } from '@mui/material';
import { AppContext } from '../../store/app-context';
import { DBContext } from '../../store/db-context';
import { dbApi } from '../../backend-adapter/BackendAdapter';
import toastr from 'toastr';
import LoadingToastr from '../common/LoadingToastr';
import AdvancedExportDialog from './AdvancedExportDialog';
import ConfirmModal from '../common/ConfirmModal';
import usePassphrasePrompt from '../../hooks/usePassphrasePrompt';

const DatabaseSettings = () => {
    const { translate: t, resetTabs } = useContext(AppContext);
    const { askPassphrase, passphraseModal } = usePassphrasePrompt();
    const { fetchAllData } = useContext(DBContext);
    const [backupDir, setBackupDir] = useState('');
    const [showAdvancedExport, setShowAdvancedExport] = useState(false);
    // Which output the AdvancedExportDialog should produce when confirmed:
    // 'folder' (legacy loose folder) or 'zip' (standardized ZIP for mobile import).
    const [advancedExportMode, setAdvancedExportMode] = useState('folder');
    const [showImportReplaceConfirm, setShowImportReplaceConfirm] = useState(false);

    // Button styling
    const primaryButtonProps = {
        variant: 'contained',
        sx: {
            fontWeight: '600',
            fontSize: '1rem',
            backgroundColor: 'var(--accent-primary)',
            color: '#f9fafb',
            '&:hover': {
                backgroundColor: 'var(--accent-primary-hover)',
            }
        }
    };

    const secondaryButtonProps = {
        variant: 'contained',
        sx: {
            fontWeight: '600',
            fontSize: '1rem',
            backgroundColor: 'var(--border-primary)',
            color: '#f9fafb',
            '&:hover': {
                backgroundColor: 'var(--accent-primary-hover)',
            }
        }
    };

    useEffect(() => {
        const fetchBackupDir = async () => {
            try {
                setBackupDir(await dbApi.getBackupDir());
            } catch (err) {
                console.error('Error fetching backup directory', err);
            }
        };

        fetchBackupDir();
    }, []);

    const handleExportDb = async () => {
        console.log('Exporting database...');
        const loader = LoadingToastr.show(t('exporting') + '...', LoadingToastr.colors.green);
        try {
            const result = await dbApi.handleExport();
            if (result) {
                console.log('Database exported successfully to ', result);
                toastr.success(t('db exported to') + ' ' + result);
            }
        } catch (err) {
            console.error('Error exporting database', err);
            toastr.error(t('db export error'));
        } finally {
            loader.hide();
        }
    };

    const handleImportDb = async () => {
        console.log('Importing database...');
        const loader = LoadingToastr.show(t('importing') + '...', LoadingToastr.colors.blue);
        try {
            const result = await dbApi.handleImport();
            if (result) {
                console.log('Database imported successfully from ', result);
                toastr.success(t('db imported from') + ' ' + result);
                await fetchAllData();
                resetTabs();
            }
        } catch (err) {
            console.error('Error importing database', err);
            toastr.error(t('db import error'));
        } finally {
            loader.hide();
        }
    };

    const handleBackupDb = async () => {
        console.log('Backing up database...');
        const loader = LoadingToastr.show(t('backing up') + '...', LoadingToastr.colors.orange);
        try {
            const result = await dbApi.handleBackup();
            if (result) {
                console.log('Database backed up successfully to ', result);
                toastr.success(t('db backed up to') + ' ' + result);
            }
        } catch (err) {
            console.error('Error backing up database', err);
            toastr.error(t('db backup error'));
        } finally {
            loader.hide();
        }
    };

    const handleChangeBackupDir = async () => {
        console.log('Changing backup directory...');
        try {
            const result = await dbApi.changeBackupDir();
            if (result) {
                setBackupDir(result);
                console.log('Backup directory changed successfully to ', result);
                toastr.success(t('backup dir changed to') + ' ' + result);
            }
        } catch (err) {
            console.error('Error changing backup directory', err);
            toastr.error(t('backup dir change error'));
        }
    };

    const handleMergeImportDb = async () => {
        console.log('Merge importing database...');
        const loader = LoadingToastr.show(t('merge importing') + '...', LoadingToastr.colors.blue);
        try {
            const result = await dbApi.handleMergeImport();
            if (result) {
                console.log('Database merge imported successfully from ', result);
                toastr.success(t('db merge imported from') + ' ' + result);
                await fetchAllData();
            }
        } catch (err) {
            console.error('Error merge importing database', err);
            toastr.error(t('db merge import error'));
        } finally {
            loader.hide();
        }
    };

    const handleLoadSampleData = async () => {
        console.log('Loading sample data...');
        try {
            const result = await dbApi.loadSampleData();
            if (result && !result.error) {
                console.log('Sample data loaded successfully:', result);
                toastr.success(t('sample data loaded') + ` (${result.count} articles)`);
                await fetchAllData();
            } else {
                console.error('Error loading sample data:', result?.error);
                toastr.error(t('sample data error'));
            }
        } catch (err) {
            console.error('Error loading sample data', err);
            toastr.error(t('sample data error'));
        }
    };

    const handleAdvancedExport = async (options) => {
        const isZip = advancedExportMode === 'zip';
        // The zip is for the phone, so it is encrypted with a passphrase
        // typed here unless the user unticks "Encrypt" (older phone app
        // versions). Folder exports stay unencrypted.
        let passphrase = null;
        if (isZip) {
            const choice = await askPassphrase('create');
            if (!choice) return;
            passphrase = choice.passphrase;
        }
        console.log(`Advanced ${isZip ? 'zip ' : ''}exporting database with options:`, options);
        const loader = LoadingToastr.show(t('exporting') + '...', LoadingToastr.colors.green);
        try {
            const result = isZip
                ? await dbApi.handleAdvancedExportZip(options, passphrase)
                : await dbApi.handleAdvancedExport(options);
            if (result) {
                console.log('Database exported successfully to ', result);
                toastr.success(t('db exported to') + ' ' + result);
            }
        } catch (err) {
            console.error('Error exporting database', err);
            toastr.error(t('db export error'));
        } finally {
            loader.hide();
        }
    };

    const openAdvancedExport = (mode) => {
        setAdvancedExportMode(mode);
        setShowAdvancedExport(true);
    };

    return (
        <>
            {passphraseModal}
            <div className='flex flex-row gap-3'>
                <div className='flex flex-col gap-3 w-fit'>
                    <Button startIcon={<FileUploadIcon />} {...secondaryButtonProps} onClick={handleBackupDb}>
                        {t('backup')}
                    </Button>
                    <Button startIcon={<FileUploadIcon />} {...primaryButtonProps} onClick={() => openAdvancedExport('folder')}>
                        {t('export')}
                    </Button>
                    <Button startIcon={<FolderZipIcon />} {...primaryButtonProps} onClick={() => openAdvancedExport('zip')}>
                        {t('export (zip)')}
                    </Button>
                    <Button startIcon={<FileDownloadIcon />} {...primaryButtonProps} onClick={handleMergeImportDb}>
                        {t('import (merge)')}
                    </Button>
                    <Button
                        startIcon={<FileDownloadIcon />}
                        {...primaryButtonProps}
                        sx={{ backgroundColor: 'red' }}
                        onClick={() => setShowImportReplaceConfirm(true)}
                    >
                        {t('import (replace)')}
                    </Button>
                    {process.env.NODE_ENV === 'development' && (
                        <Button startIcon={<DatasetIcon />} {...secondaryButtonProps} onClick={handleLoadSampleData}>
                            {t('load sample data')}
                        </Button>
                    )}
                </div>
                <div className='h-fit flex flex-row'>
                    <Typography variant="body1" className='p-1' sx={{ color: 'var(--text-primary)' }}>{t('backup folder')}: </Typography>
                    <Typography variant="body2" onClick={handleChangeBackupDir}
                        className='border-4 border-blue-500 rounded-lg p-1 cursor-pointer'
                        sx={{ color: 'var(--text-primary)' }}>
                        {backupDir}
                    </Typography>
                </div>
            </div>

            <AdvancedExportDialog
                isOpen={showAdvancedExport}
                onClose={() => setShowAdvancedExport(false)}
                onExport={handleAdvancedExport}
            />

            <ConfirmModal
                message={t('db import replace warning')}
                isOpen={showImportReplaceConfirm}
                onClose={() => setShowImportReplaceConfirm(false)}
                onConfirm={() => {
                    setShowImportReplaceConfirm(false);
                    handleImportDb();
                }}
            />
        </>
    );
};

export default DatabaseSettings;
