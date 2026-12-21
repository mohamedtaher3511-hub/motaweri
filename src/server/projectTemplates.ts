import { GeneratedFile, ProjectSpec } from './types.ts';
import {
  extractSdkVersion,
  sanitizeAndroidPackageName,
  sanitizeKotlinString,
  sanitizeXmlText,
  sha256Hex,
} from './security.ts';

function makeFallbackFile(path: string, language: string, content: string): GeneratedFile {
  const normalized = content.endsWith('\n') ? content : `${content}\n`;
  return {
    path,
    language,
    content: normalized,
    size: Buffer.byteLength(normalized, 'utf8'),
    sha256: sha256Hex(normalized),
    origin: 'fallback',
  };
}

/**
 * Generates a complete, buildable Android (Kotlin + Jetpack Compose + Material 3)
 * project scaffold clearly tagged as fallback origin.
 */
export function buildAndroidFallbackProject(spec: ProjectSpec): GeneratedFile[] {
  const pkg = sanitizeAndroidPackageName(spec.packageName);
  const pkgPath = pkg.replace(/\./g, '/');
  const minSdk = extractSdkVersion(spec.minSdkLevel ?? spec.minAndroidVersion, 21);
  const targetSdk = Math.max(minSdk, extractSdkVersion(spec.targetSdkLevel ?? spec.targetAndroidVersion, 35));
  const compileSdk = Math.max(targetSdk, 35);
  const safeAppNameXml = sanitizeXmlText(spec.appName || 'Motaweri App');
  const safeAppNameKt = sanitizeKotlinString(spec.appName || 'Motaweri App');
  const safeSummaryKt = sanitizeKotlinString(spec.summary || 'تطبيق Android مبني وفق مواصفات المشروع المعتمدة.');
  const featureItems = (spec.features && spec.features.length > 0
    ? spec.features
    : ['واجهة Material 3 متجاوبة', 'دعم العربية RTL', 'جاهز للتخصيص والبناء']
  ).slice(0, 8);
  const kotlinFeaturesList = featureItems
    .map((f) => `        "${sanitizeKotlinString(f)}"`)
    .join(',\n');

  const safeSlug = pkg.replace(/[^a-zA-Z0-9]/g, '_');

  return [
    makeFallbackFile(
      'settings.gradle.kts',
      'kotlin',
      `pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "${safeSlug}"
include(":app")`
    ),
    makeFallbackFile(
      'build.gradle.kts',
      'kotlin',
      `plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.kotlin.android) apply false
    alias(libs.plugins.kotlin.compose) apply false
}`
    ),
    makeFallbackFile(
      'gradle.properties',
      'ini',
      `org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8
android.useAndroidX=true
kotlin.code.style=official
android.nonTransitiveRClass=true`
    ),
    makeFallbackFile(
      'gradle/libs.versions.toml',
      'ini',
      `[versions]
agp = "8.7.3"
kotlin = "2.1.0"
coreKtx = "1.15.0"
lifecycleRuntimeKtx = "2.8.7"
activityCompose = "1.9.3"
composeBom = "2024.12.01"
junit = "4.13.2"
junitVersion = "1.2.1"
espressoCore = "3.6.1"

[libraries]
androidx-core-ktx = { group = "androidx.core", name = "core-ktx", version.ref = "coreKtx" }
androidx-lifecycle-runtime-ktx = { group = "androidx.lifecycle", name = "lifecycle-runtime-ktx", version.ref = "lifecycleRuntimeKtx" }
androidx-activity-compose = { group = "androidx.activity", name = "activity-compose", version.ref = "activityCompose" }
androidx-compose-bom = { group = "androidx.compose", name = "compose-bom", version.ref = "composeBom" }
androidx-ui = { group = "androidx.compose.ui", name = "ui" }
androidx-ui-graphics = { group = "androidx.compose.ui", name = "ui-graphics" }
androidx-ui-tooling-preview = { group = "androidx.compose.ui", name = "ui-tooling-preview" }
androidx-material3 = { group = "androidx.compose.material3", name = "material3" }
junit = { group = "junit", name = "junit", version.ref = "junit" }
androidx-junit = { group = "androidx.test.ext", name = "junit", version.ref = "junitVersion" }
androidx-espresso-core = { group = "androidx.test.espresso", name = "espresso-core", version.ref = "espressoCore" }

[plugins]
android-application = { id = "com.android.application", version.ref = "agp" }
kotlin-android = { id = "org.jetbrains.kotlin.android", version.ref = "kotlin" }
kotlin-compose = { id = "org.jetbrains.kotlin.plugin.compose", version.ref = "kotlin" }`
    ),
    makeFallbackFile(
      'app/build.gradle.kts',
      'kotlin',
      `plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "${pkg}"
    compileSdk = ${compileSdk}

    defaultConfig {
        applicationId = "${pkg}"
        minSdk = ${minSdk}
        targetSdk = ${targetSdk}
        versionCode = 1
        versionName = "1.0.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.ui)
    implementation(libs.androidx.ui.graphics)
    implementation(libs.androidx.ui.tooling.preview)
    implementation(libs.androidx.material3)

    testImplementation(libs.junit)
    androidTestImplementation(libs.androidx.junit)
    androidTestImplementation(libs.androidx.espresso.core)
}`
    ),
    makeFallbackFile(
      'app/proguard-rules.pro',
      'ini',
      `# Keep Compose runtime metadata
-keepattributes *Annotation*,InnerClasses,EnclosingMethod,Signature`
    ),
    makeFallbackFile(
      'app/src/main/AndroidManifest.xml',
      'xml',
      `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />

    <application
        android:allowBackup="true"
        android:fullBackupContent="@xml/backup_rules"
        android:label="@string/app_name"
        android:supportsRtl="true"
        android:theme="@style/Theme.GeneratedApp">
        <activity
            android:name=".MainActivity"
            android:exported="true"
            android:theme="@style/Theme.GeneratedApp">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>`
    ),
    makeFallbackFile(
      'app/src/main/res/xml/backup_rules.xml',
      'xml',
      `<?xml version="1.0" encoding="utf-8"?>
<full-backup-content>
    <exclude domain="sharedpref" path="sensitive_prefs.xml" />
</full-backup-content>`
    ),
    makeFallbackFile(
      'app/src/main/res/values/strings.xml',
      'xml',
      `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">${safeAppNameXml}</string>
</resources>`
    ),
    makeFallbackFile(
      'app/src/main/res/values/themes.xml',
      'xml',
      `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="Theme.GeneratedApp" parent="android:Theme.Material.Light.NoActionBar" />
</resources>`
    ),
    makeFallbackFile(
      `app/src/main/java/${pkgPath}/ui/theme/Color.kt`,
      'kotlin',
      `package ${pkg}.ui.theme

import androidx.compose.ui.graphics.Color

val AmberPrimary = Color(0xFFF59E0B)
val SlateBackground = Color(0xFF020617)
val SlateSurface = Color(0xFF0F172A)
val SlateOnSurface = Color(0xFFF1F5F9)
val SlateMuted = Color(0xFF94A3B8)`
    ),
    makeFallbackFile(
      `app/src/main/java/${pkgPath}/ui/theme/Type.kt`,
      'kotlin',
      `package ${pkg}.ui.theme

import androidx.compose.material3.Typography
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

val AppTypography = Typography(
    headlineSmall = TextStyle(
        fontWeight = FontWeight.Bold,
        fontSize = 22.sp,
        lineHeight = 28.sp
    ),
    titleMedium = TextStyle(
        fontWeight = FontWeight.SemiBold,
        fontSize = 16.sp,
        lineHeight = 22.sp
    ),
    bodyMedium = TextStyle(
        fontWeight = FontWeight.Normal,
        fontSize = 14.sp,
        lineHeight = 20.sp
    )
)`
    ),
    makeFallbackFile(
      `app/src/main/java/${pkgPath}/ui/theme/Theme.kt`,
      'kotlin',
      `package ${pkg}.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable

private val DarkPalette = darkColorScheme(
    primary = AmberPrimary,
    background = SlateBackground,
    surface = SlateSurface,
    onPrimary = SlateBackground,
    onBackground = SlateOnSurface,
    onSurface = SlateOnSurface,
    secondary = SlateMuted
)

@Composable
fun GeneratedAppTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = DarkPalette,
        typography = AppTypography,
        content = content
    )
}`
    ),
    makeFallbackFile(
      `app/src/main/java/${pkgPath}/ui/screens/HomeScreen.kt`,
      'kotlin',
      `package ${pkg}.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

data class ProjectOverview(
    val title: String,
    val summary: String,
    val features: List<String>
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(overview: ProjectOverview) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(overview.title) },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                    titleContentColor = MaterialTheme.colorScheme.primary
                )
            )
        }
    ) { innerPadding ->
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            item {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)
                ) {
                    Column(modifier = Modifier.padding(16.dp)) {
                        Text(
                            text = overview.title,
                            style = MaterialTheme.typography.headlineSmall,
                            color = MaterialTheme.colorScheme.onSurface
                        )
                        Spacer(modifier = Modifier.height(6.dp))
                        Text(
                            text = overview.summary,
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.secondary
                        )
                    }
                }
            }
            itemsIndexed(overview.features) { index, feature ->
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)
                ) {
                    Column(modifier = Modifier.padding(14.dp)) {
                        Text(
                            text = "\${index + 1}. $feature",
                            style = MaterialTheme.typography.titleMedium,
                            color = MaterialTheme.colorScheme.onSurface
                        )
                    }
                }
            }
        }
    }
}`
    ),
    makeFallbackFile(
      `app/src/main/java/${pkgPath}/MainActivity.kt`,
      'kotlin',
      `package ${pkg}

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import ${pkg}.ui.screens.HomeScreen
import ${pkg}.ui.screens.ProjectOverview
import ${pkg}.ui.theme.GeneratedAppTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val overview = ProjectOverview(
            title = "${safeAppNameKt}",
            summary = "${safeSummaryKt}",
            features = listOf(
${kotlinFeaturesList}
            )
        )
        setContent {
            GeneratedAppTheme {
                Surface(
                    modifier = Modifier.fillMaxSize(),
                    color = MaterialTheme.colorScheme.background
                ) {
                    HomeScreen(overview = overview)
                }
            }
        }
    }
}`
    ),
    makeFallbackFile(
      `app/src/test/java/${pkgPath}/AppUnitTest.kt`,
      'kotlin',
      `package ${pkg}

import ${pkg}.ui.screens.ProjectOverview
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUnitTest {
    @Test
    fun projectOverviewHoldsConfiguredFeatures() {
        val overview = ProjectOverview(
            title = "${safeAppNameKt}",
            summary = "${safeSummaryKt}",
            features = listOf(
${kotlinFeaturesList}
            )
        )
        assertEquals("${safeAppNameKt}", overview.title)
        assertTrue(overview.features.isNotEmpty())
    }
}`
    ),
  ];
}

/**
 * Generates a complete, buildable React + TypeScript + Vite website scaffold
 * clearly tagged as fallback origin.
 */
export function buildWebsiteFallbackProject(spec: ProjectSpec): GeneratedFile[] {
  const pkgName =
    (spec.appName || 'motaweri-site')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'motaweri-site';

  const features = spec.features && spec.features.length > 0
    ? spec.features
    : ['واجهة عربية متجاوبة', 'هيكلة React وTypeScript منظمة', 'جاهزة لبناء Vite'];

  const screens = spec.uiScreens && spec.uiScreens.length > 0
    ? spec.uiScreens
    : ['الرئيسية', 'المميزات', 'حول المشروع'];

  const escapedJsonTitle = JSON.stringify(spec.appName || 'Motaweri Website');
  const escapedJsonSummary = JSON.stringify(spec.summary || '');
  const escapedJsonFeatures = JSON.stringify(features, null, 2);
  const escapedJsonScreens = JSON.stringify(screens, null, 2);

  return [
    makeFallbackFile(
      'package.json',
      'json',
      JSON.stringify(
        {
          name: pkgName,
          private: true,
          version: '1.0.0',
          type: 'module',
          scripts: {
            dev: 'vite',
            build: 'tsc --noEmit && vite build',
            preview: 'vite preview',
            lint: 'tsc --noEmit',
          },
          dependencies: {
            react: '^19.0.0',
            'react-dom': '^19.0.0',
          },
          devDependencies: {
            '@types/react': '^19.0.0',
            '@types/react-dom': '^19.0.0',
            '@vitejs/plugin-react': '^4.3.4',
            typescript: '^5.7.2',
            vite: '^6.0.5',
          },
        },
        null,
        2
      )
    ),
    makeFallbackFile(
      'tsconfig.json',
      'json',
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            useDefineForClassFields: true,
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            module: 'ESNext',
            skipLibCheck: true,
            moduleResolution: 'bundler',
            allowImportingTsExtensions: true,
            isolatedModules: true,
            moduleDetection: 'force',
            noEmit: true,
            jsx: 'react-jsx',
            strict: true,
          },
          include: ['src'],
        },
        null,
        2
      )
    ),
    makeFallbackFile(
      'vite.config.ts',
      'typescript',
      `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
});`
    ),
    makeFallbackFile(
      'index.html',
      'html',
      `<!doctype html>
<html lang="ar" dir="rtl">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${sanitizeXmlText(spec.appName || 'Motaweri Website')}</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>`
    ),
    makeFallbackFile(
      'src/index.css',
      'css',
      `:root {
  color-scheme: dark;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background-color: #020617;
  color: #f1f5f9;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  background: #020617;
  color: #f1f5f9;
}

.app-shell {
  max-width: 980px;
  margin: 0 auto;
  padding: 24px 16px 48px;
}

.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 20px;
  background: #0f172a;
  border: 1px solid #1e293b;
  border-radius: 16px;
  margin-bottom: 24px;
}

.nav {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.nav-btn {
  border: 1px solid #334155;
  background: #020617;
  color: #cbd5e1;
  border-radius: 10px;
  padding: 8px 14px;
  cursor: pointer;
  font-size: 13px;
}

.nav-btn.active {
  background: #f59e0b;
  color: #020617;
  border-color: #f59e0b;
  font-weight: 700;
}

.hero {
  background: #0f172a;
  border: 1px solid #1e293b;
  border-radius: 20px;
  padding: 28px;
  margin-bottom: 20px;
}

.hero h1 {
  margin: 0 0 10px;
  font-size: 28px;
  color: #fbbf24;
}

.hero p {
  margin: 0;
  color: #94a3b8;
  line-height: 1.7;
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 14px;
}

.card {
  background: #0f172a;
  border: 1px solid #1e293b;
  border-radius: 14px;
  padding: 18px;
}

.footer {
  margin-top: 32px;
  text-align: center;
  color: #64748b;
  font-size: 12px;
}`
    ),
    makeFallbackFile(
      'src/data/project.ts',
      'typescript',
      `export const PROJECT_DATA = {
  title: ${escapedJsonTitle},
  summary: ${escapedJsonSummary},
  features: ${escapedJsonFeatures} as string[],
  sections: ${escapedJsonScreens} as string[],
};`
    ),
    makeFallbackFile(
      'src/components/Header.tsx',
      'typescript',
      `interface HeaderProps {
  title: string;
  sections: string[];
  activeSection: string;
  onSelectSection: (section: string) => void;
}

export function Header({ title, sections, activeSection, onSelectSection }: HeaderProps) {
  return (
    <header className="header">
      <strong>{title}</strong>
      <nav className="nav" aria-label="التنقل الرئيسي">
        {sections.map((section) => (
          <button
            key={section}
            type="button"
            className={\`nav-btn \${activeSection === section ? 'active' : ''}\`}
            onClick={() => onSelectSection(section)}
          >
            {section}
          </button>
        ))}
      </nav>
    </header>
  );
}`
    ),
    makeFallbackFile(
      'src/components/FeatureGrid.tsx',
      'typescript',
      `interface FeatureGridProps {
  features: string[];
}

export function FeatureGrid({ features }: FeatureGridProps) {
  return (
    <section className="grid" aria-label="مميزات المشروع">
      {features.map((feature, index) => (
        <article className="card" key={\`\${index}-\${feature}\`}>
          <h3>{index + 1}. {feature}</h3>
        </article>
      ))}
    </section>
  );
}`
    ),
    makeFallbackFile(
      'src/components/AppFooter.tsx',
      'typescript',
      `interface AppFooterProps {
  title: string;
}

export function AppFooter({ title }: AppFooterProps) {
  return (
    <footer className="footer">
      <p>{title} — تم توليد هيكل المشروع عبر MOTAWERI / BANJAR</p>
    </footer>
  );
}`
    ),
    makeFallbackFile(
      'src/App.tsx',
      'typescript',
      `import { useState } from 'react';
import { Header } from './components/Header';
import { FeatureGrid } from './components/FeatureGrid';
import { AppFooter } from './components/AppFooter';
import { PROJECT_DATA } from './data/project';

export default function App() {
  const [activeSection, setActiveSection] = useState(PROJECT_DATA.sections[0] || 'الرئيسية');

  return (
    <div className="app-shell">
      <Header
        title={PROJECT_DATA.title}
        sections={PROJECT_DATA.sections}
        activeSection={activeSection}
        onSelectSection={setActiveSection}
      />
      <main>
        <section className="hero">
          <h1>{PROJECT_DATA.title}</h1>
          <p>{PROJECT_DATA.summary}</p>
          <p style={{ marginTop: 12, color: '#cbd5e1' }}>القسم النشط: {activeSection}</p>
        </section>
        <FeatureGrid features={PROJECT_DATA.features} />
      </main>
      <AppFooter title={PROJECT_DATA.title} />
    </div>
  );
}`
    ),
    makeFallbackFile(
      'src/main.tsx',
      'typescript',
      `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);`
    ),
  ];
}
