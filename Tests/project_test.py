"""Exercise the project synchronizer on an isolated copy, never the signed project."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
class ProjectSyncTests(unittest.TestCase):
    def test_preserves_settings_scheme_and_custom_objects(self):
        with tempfile.TemporaryDirectory(prefix='auditor-project-test-') as temp:
            root = Path(temp)
            for name in ['Scripts', 'Host', 'Shared', 'Extension', 'Config', 'SafariCookieAuditor.xcodeproj']:
                shutil.copytree(ROOT/name, root/name)
            project = root/'SafariCookieAuditor.xcodeproj/project.pbxproj'
            def read():
                return json.loads(subprocess.check_output(['plutil','-convert','json','-o','-',str(project)]))
            data = read()
            for item in data['objects'].values():
                if item['isa'] == 'XCBuildConfiguration':
                    item['buildSettings']['DEVELOPMENT_TEAM'] = 'SYNTHETIC_TEAM'
                    item['buildSettings']['CUSTOM_TEST_SETTING'] = 'retain me'
            data['objects']['CUSTOM_TEST_OBJECT'] = {'isa':'PBXGroup','children':[],'name':'Custom group','sourceTree':'<group>'}
            project.write_text(json.dumps(data))
            scheme = root/'SafariCookieAuditor.xcodeproj/xcshareddata/xcschemes/SafariCookieAuditor.xcscheme'
            scheme.write_text(scheme.read_text().replace('</Scheme>', '<!-- preserve me --></Scheme>'))
            original_scheme = scheme.read_bytes()
            (root/'Extension/Resources/new-module.js').write_text('export const synthetic = true;\n')
            command = ['python3',str(root/'Scripts/generate_project.py')]
            self.assertNotEqual(subprocess.run(command+['--check'],capture_output=True).returncode,0)
            subprocess.run(command,check=True,capture_output=True)
            updated=read()
            for key,original in data['objects'].items():
                if original['isa'] in ['XCBuildConfiguration','PBXProject','PBXNativeTarget'] or key=='CUSTOM_TEST_OBJECT':
                    self.assertEqual(updated['objects'][key],original)
            self.assertEqual(scheme.read_bytes(),original_scheme)
            self.assertTrue(any(item.get('path')=='Extension/Resources/new-module.js' for item in updated['objects'].values()))
            first=project.read_bytes()
            subprocess.run(command,check=True,capture_output=True)
            self.assertEqual(project.read_bytes(),first)
            subprocess.run(command+['--check'],check=True,capture_output=True)

    def test_detects_removed_and_renamed_managed_resources(self):
        with tempfile.TemporaryDirectory(prefix='auditor-project-prune-') as temp:
            root=Path(temp)
            for name in ['Scripts','Host','Shared','Extension','Config','SafariCookieAuditor.xcodeproj']:
                shutil.copytree(ROOT/name,root/name)
            command=['python3',str(root/'Scripts/generate_project.py')]
            project=root/'SafariCookieAuditor.xcodeproj/project.pbxproj'
            original=project.read_bytes()
            (root/'Extension/Resources/cleanup.js').rename(root/'Extension/Resources/renamed-cleanup.js')
            result=subprocess.run(command+['--check'],capture_output=True,text=True)
            self.assertNotEqual(result.returncode,0)
            self.assertIn('Missing managed files',result.stderr)
            self.assertEqual(project.read_bytes(),original)
            self.assertNotEqual(subprocess.run(command,capture_output=True).returncode,0)
            subprocess.run(command+['--prune'],check=True,capture_output=True)
            subprocess.run(command+['--check'],check=True,capture_output=True)
            data=json.loads(subprocess.check_output(['plutil','-convert','json','-o','-',str(project)]))
            paths={item.get('path') for item in data['objects'].values()}
            self.assertNotIn('Extension/Resources/cleanup.js',paths)
            self.assertIn('Extension/Resources/renamed-cleanup.js',paths)
            for item in data['objects'].values():
                if item.get('isa')=='PBXBuildFile': self.assertIn(item['fileRef'],data['objects'])

if __name__ == '__main__': unittest.main()
