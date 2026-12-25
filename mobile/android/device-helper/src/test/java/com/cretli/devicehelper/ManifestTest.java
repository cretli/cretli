package com.cretli.devicehelper;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

import javax.xml.parsers.DocumentBuilderFactory;

public class ManifestTest {
    @Test
    public void theKeyWriterIsTheOnlyExportedEntryBesidesTheLauncher() throws Exception {
        org.w3c.dom.Document manifest = DocumentBuilderFactory.newInstance().newDocumentBuilder()
                .parse(new File("src/main/AndroidManifest.xml"));
        List<String> exported = new ArrayList<>();
        for (String tag : new String[] {"activity", "service", "receiver", "provider"}) {
            NodeList nodes = manifest.getElementsByTagName(tag);
            for (int i = 0; i < nodes.getLength(); i++) {
                Element element = (Element) nodes.item(i);
                if ("true".equals(element.getAttribute("android:exported"))) {
                    exported.add(element.getAttribute("android:name") + " "
                            + element.getAttribute("android:permission"));
                }
            }
        }
        assertEquals(List.of(".StatusActivity ", ".ProvisionProvider android.permission.DUMP"), exported);
        Element application = (Element) manifest.getElementsByTagName("application").item(0);
        assertEquals("false", application.getAttribute("android:allowBackup"));
    }

    @Test
    public void onlyShellAndRootMayProvision() {
        // android.os.Process.SHELL_UID and ROOT_UID.
        assertTrue(ProvisionProvider.allowed(2000));
        assertTrue(ProvisionProvider.allowed(0));
        for (int uid : new int[] {1000, 2001, 10000, 10123, 1010123}) {
            assertFalse("uid " + uid, ProvisionProvider.allowed(uid));
        }
    }
}
