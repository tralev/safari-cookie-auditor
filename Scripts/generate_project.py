#!/usr/bin/env python3
"""Create or synchronize project file references without replacing Xcode settings."""
import hashlib
import json
import argparse
import subprocess
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
objects = {}
def ident(name): return hashlib.sha256(name.encode()).hexdigest()[:24].upper()
def obj(object_key, isa, **fields):
    key=ident(object_key); objects[key]=dict(isa=isa,**fields); return key
def file(path,kind): return obj('file:'+path,'PBXFileReference',lastKnownFileType=kind,path=path,sourceTree='<group>')
def build(name,reference,**extra): return obj('build:'+name,'PBXBuildFile',fileRef=reference,**extra)
shared=[file(str(p.relative_to(ROOT)), 'sourcecode.swift') for p in sorted((ROOT/'Shared').glob('*.swift'))]
host=[file(str(p.relative_to(ROOT)), 'sourcecode.swift') for p in sorted((ROOT/'Host').glob('*.swift'))]+shared
extension=[file(str(p.relative_to(ROOT)), 'sourcecode.swift') for p in sorted((ROOT/'Extension').glob('*.swift'))]+shared
resources=[file('Extension/Resources/'+p.name,{'.js':'sourcecode.javascript','.json':'text.json','.html':'text.html','.css':'text.css'}.get(p.suffix,'text')) for p in sorted((ROOT/'Extension/Resources').iterdir()) if p.is_file()]
config=file('Config/Local.xcconfig','text.xcconfig')
other=[file('Config/'+p.name,'text.plist.xml') for p in sorted((ROOT/'Config').iterdir()) if p.suffix!='.xcconfig']
app=obj('product:app','PBXFileReference',explicitFileType='wrapper.application',path='SafariCookieAuditor.app',sourceTree='BUILT_PRODUCTS_DIR')
appex=obj('product:extension','PBXFileReference',explicitFileType='wrapper.app-extension',path='SafariCookieAuditorExtension.appex',sourceTree='BUILT_PRODUCTS_DIR')
products=obj('products','PBXGroup',children=[app,appex],name='Products',sourceTree='<group>')
root=obj('root','PBXGroup',children=list(dict.fromkeys(host+extension+resources+[config]+other+[products])),sourceTree='<group>')
def phase(key,kind,files,**extra): return obj(key,kind,buildActionMask=2147483647,files=files,runOnlyForDeploymentPostprocessing=0,**extra)
host_sources=phase('host-sources','PBXSourcesBuildPhase',[build('host:'+f,f) for f in host])
extension_sources=phase('extension-sources','PBXSourcesBuildPhase',[build('extension:'+f,f) for f in extension])
resource_phase=phase('resources','PBXResourcesBuildPhase',[build('resource:'+f,f) for f in resources])
embed=phase('embed','PBXCopyFilesBuildPhase',[build('embed',appex,settings={'ATTRIBUTES':['RemoveHeadersOnCopy','CodeSignOnCopy']})],dstPath='',dstSubfolderSpec=13,name='Embed App Extensions')
def configurations(scope,base):
    refs=[]
    for mode in ['Debug','Release']:
        settings=dict(base)
        settings.update(SWIFT_OPTIMIZATION_LEVEL='-Onone' if mode=='Debug' else '-O',DEBUG_INFORMATION_FORMAT='dwarf' if mode=='Debug' else 'dwarf-with-dsym')
        if mode=='Debug': settings['SWIFT_ACTIVE_COMPILATION_CONDITIONS']='DEBUG'
        refs.append(obj(scope+mode,'XCBuildConfiguration',baseConfigurationReference=config,buildSettings=settings,name=mode))
    return obj(scope+'config-list','XCConfigurationList',buildConfigurations=refs,defaultConfigurationIsVisible=0,defaultConfigurationName='Release')
host_config=configurations('host',dict(PRODUCT_NAME='SafariCookieAuditor',PRODUCT_BUNDLE_IDENTIFIER='$(AUDIT_BUNDLE_ID)',INFOPLIST_FILE='Config/Host-Info.plist',CODE_SIGN_ENTITLEMENTS='Config/Host.entitlements',ENABLE_APP_SANDBOX='NO',OTHER_LDFLAGS=['$(inherited)','-lsqlite3'],LD_RUNPATH_SEARCH_PATHS=['$(inherited)','@executable_path/../Frameworks']))
extension_config=configurations('extension',dict(PRODUCT_NAME='SafariCookieAuditorExtension',PRODUCT_BUNDLE_IDENTIFIER='$(AUDIT_BUNDLE_ID).Extension',INFOPLIST_FILE='Config/Extension-Info.plist',CODE_SIGN_ENTITLEMENTS='Config/Extension.entitlements',ENABLE_APP_SANDBOX='YES',APPLICATION_EXTENSION_API_ONLY='YES',SKIP_INSTALL='YES',LD_RUNPATH_SEARCH_PATHS=['$(inherited)','@executable_path/../Frameworks','@executable_path/../../../../Frameworks']))
extension_target=obj('extension-target','PBXNativeTarget',buildConfigurationList=extension_config,buildPhases=[extension_sources,resource_phase],buildRules=[],dependencies=[],name='SafariCookieAuditorExtension',productName='SafariCookieAuditorExtension',productReference=appex,productType='com.apple.product-type.app-extension')
proxy=obj('proxy','PBXContainerItemProxy',containerPortal=ident('project'),proxyType=1,remoteGlobalIDString=extension_target,remoteInfo='SafariCookieAuditorExtension')
dependency=obj('dependency','PBXTargetDependency',target=extension_target, targetProxy=proxy)
host_target=obj('host-target','PBXNativeTarget',buildConfigurationList=host_config,buildPhases=[host_sources,embed],buildRules=[],dependencies=[dependency],name='SafariCookieAuditor',productName='SafariCookieAuditor',productReference=app,productType='com.apple.product-type.application')
project_config=configurations('project',dict(SDKROOT='macosx',CLANG_ENABLE_MODULES='YES',CLANG_ENABLE_OBJC_ARC='YES',ALWAYS_SEARCH_USER_PATHS='NO',COPY_PHASE_STRIP='NO',ENABLE_USER_SCRIPT_SANDBOXING='YES'))
project=obj('project','PBXProject',attributes={'LastUpgradeCheck':'1600','TargetAttributes':{host_target:{'ProvisioningStyle':'Automatic','SystemCapabilities':{'com.apple.ApplicationGroups.iOS':{'enabled':1}}},extension_target:{'ProvisioningStyle':'Automatic','SystemCapabilities':{'com.apple.ApplicationGroups.iOS':{'enabled':1},'com.apple.Sandbox':{'enabled':1}}}}},buildConfigurationList=project_config,compatibilityVersion='Xcode 14.0',developmentRegion='en',hasScannedForEncodings=0,knownRegions=['en','Base'],mainGroup=root,productRefGroup=products,projectDirPath='',projectRoot='',targets=[host_target,extension_target])
def encode(value,level=0):
    if isinstance(value,dict): return '{\n'+''.join('\t'*(level+1)+json.dumps(str(k))+' = '+encode(v,level+1)+';\n' for k,v in value.items())+'\t'*level+'}'
    if isinstance(value,list): return '('+', '.join(encode(v,level) for v in value)+(',' if value else '')+')'
    if isinstance(value,int): return str(value)
    return json.dumps(value)
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--check', action='store_true', help='Fail if source/resource references need synchronization; write nothing.')
parser.add_argument('--prune', action='store_true', help='Remove obsolete managed file references; never remove custom build objects.')
args = parser.parse_args()
project_dir = ROOT/'SafariCookieAuditor.xcodeproj'
project_file = project_dir/'project.pbxproj'
scheme = project_dir/'xcshareddata/xcschemes/SafariCookieAuditor.xcscheme'
generated = dict(archiveVersion=1, classes={}, objectVersion=56, objects=objects, rootObject=project)
if project_file.exists():
    existing = json.loads(subprocess.check_output(['plutil', '-convert', 'json', '-o', '-', str(project_file)]))
    graph = existing['objects']
    # Only add managed file/build references and their memberships. Preserve all
    # configurations, signing, target attributes, custom phases, and user scheme edits.
    for key in [root, host_sources, extension_sources, resource_phase]:
        if graph.get(key, {}).get('isa') != objects[key]['isa']:
            raise SystemExit('Project structure is unfamiliar; no files were changed.')
    changed = False
    stale = {key: item['path'] for key, item in graph.items()
             if item.get('isa') == 'PBXFileReference' and isinstance(item.get('path'), str)
             and key == ident('file:' + item['path'])
             and item['path'].startswith(('Host/', 'Shared/', 'Extension/', 'Config/'))
             and not (ROOT/item['path']).is_file()}
    if stale:
        names = ', '.join(sorted(stale.values()))
        if args.check or not args.prune:
            raise SystemExit('Missing managed files: ' + names + '. Restore them, or explicitly synchronize with --prune after a rename/removal.')
        stale_builds = {key for key, item in graph.items() if item.get('isa') == 'PBXBuildFile' and item.get('fileRef') in stale}
        allowed_builds = {ident('build:' + role + ':' + ref) for ref in stale for role in ['host', 'extension', 'resource']}
        if stale_builds - allowed_builds:
            raise SystemExit('A missing managed file has custom build references; no files were changed.')
        removed = set(stale) | stale_builds
        for key, item in graph.items():
            for field in ['children', 'files']:
                if field in item and isinstance(item[field], list):
                    if field == 'files' and set(item[field]) & removed and key not in [host_sources, extension_sources, resource_phase]:
                        raise SystemExit('A missing managed file is used by a custom build phase; no files were changed.')
                    item[field] = [ref for ref in item[field] if ref not in removed]
        for key in removed: del graph[key]
        changed = True
    managed_refs = list(dict.fromkeys(host + extension + resources + [config] + other))
    managed_builds = [ref for phase_key in [host_sources, extension_sources, resource_phase] for ref in objects[phase_key]['files']]
    for key in managed_refs + managed_builds:
        if key not in graph:
            graph[key] = objects[key]
            changed = True
        elif graph[key].get('isa') != objects[key]['isa'] or any(graph[key].get(field) != objects[key].get(field) for field in ['path', 'fileRef'] if field in objects[key]):
            raise SystemExit('Conflicting managed file reference; no files were changed.')
    for key, field, refs in [(root, 'children', managed_refs)] + [(key, 'files', objects[key]['files']) for key in [host_sources, extension_sources, resource_phase]]:
        for ref in refs:
            if ref not in graph[key][field]:
                graph[key][field].append(ref)
                changed = True
    output = existing
else:
    changed = True
    output = generated
if args.check:
    if changed or not scheme.exists():
        raise SystemExit('Project references need synchronization. Run python3 Scripts/generate_project.py.')
    print('Project references are current; settings and scheme unchanged.')
    raise SystemExit(0)
project_dir.mkdir(exist_ok=True)
if changed:
    temporary = project_file.with_suffix('.pbxproj.tmp')
    temporary.write_text('// !$*UTF8*$!\n' + encode(output) + '\n')
    temporary.replace(project_file)
if scheme.exists():
    print('Synchronized project references; preserved build settings and scheme.')
    raise SystemExit(0)
scheme.parent.mkdir(parents=True, exist_ok=True)
ref=f'<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{host_target}" BuildableName="SafariCookieAuditor.app" BlueprintName="SafariCookieAuditor" ReferencedContainer="container:SafariCookieAuditor.xcodeproj"/>'
scheme.write_text(f'''<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="1600" version="1.3">
<BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES"><BuildActionEntries><BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES">{ref}</BuildActionEntry></BuildActionEntries></BuildAction>
<LaunchAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.LLDB" launchStyle="0" useCustomWorkingDirectory="NO" ignoresPersistentStateOnLaunch="NO" debugDocumentVersioning="YES" debugServiceExtension="internal" allowLocationSimulation="YES"><BuildableProductRunnable runnableDebuggingMode="0">{ref}</BuildableProductRunnable></LaunchAction>
<ProfileAction buildConfiguration="Release" shouldUseLaunchSchemeArgsEnv="YES" savedToolIdentifier="" useCustomWorkingDirectory="NO" debugDocumentVersioning="YES"><BuildableProductRunnable runnableDebuggingMode="0">{ref}</BuildableProductRunnable></ProfileAction>
<AnalyzeAction buildConfiguration="Debug"/><ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="YES"/>
</Scheme>
''')
print('Generated SafariCookieAuditor.xcodeproj')
