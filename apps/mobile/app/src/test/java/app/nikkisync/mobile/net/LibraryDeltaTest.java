package app.nikkisync.mobile.net;

import app.nikkisync.mobile.model.Models.*;
import java.util.*;
import java.util.concurrent.CancellationException;
import java.util.concurrent.atomic.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class LibraryDeltaTest {
    @Test public void permissionChangeBetweenFeedAndSummaryRechecksCacheFenceBeforeFullRead()throws Exception{
        AtomicInteger checks=new AtomicInteger();
        var result=LibraryPager.read((cursor,n)->{
            assertEquals(1,checks.get());return new AssetPage(List.of(),null,9);
        },()->true,null,base,after->{
            assertEquals(3,after);checks.incrementAndGet();return new Changes(List.of(),9,true);
        },(r,n)->new AssetPage(List.of(),null,9),feed);
        assertNull(result.patch());assertTrue(result.items().isEmpty());
    }
    static AssetSummary asset(String id,String time,long rev){
        return new AssetSummary(id,"photo",time==null?"deleted":"ready",time,"100",rev,100,100,false,true,"t","p","1","explicit");
    }
    static Change event(String id,String type,long rev){return new Change(rev,"asset."+type,id,"2026");}
    static List<String> ids(List<AssetSummary> list){return list.stream().map(AssetSummary::assetId).toList();}
    final AssetSummary a=asset("a","2026-12-03",1),b=asset("b","2026-12-02",2),c=asset("c","2026-12-02",3);
    final LibraryPager.Snapshot base=new LibraryPager.Snapshot(List.of(a,b,c),3);
    final Changes feed=new Changes(List.of(event("a","updated",4),event("d","created",5),event("a","updated",6),
        event("b","deleted",7)),8,false); // 8 belongs to an unshared UID.
    final AssetSummary d=asset("d","2026-12-02",5),moved=asset("a","2026-12-01",6),tombstone=asset("b",null,7);
    final AssetPage updates=new AssetPage(List.of(d,moved,tombstone),null,8);

    @Test public void liveAndReconnectMergeRepeatedUpdatesMovesTiesDeletionAndHiddenTail()throws Exception{
        for(boolean live:List.of(true,false)){
            AtomicInteger probes=new AtomicInteger(),feeds=new AtomicInteger(),requests=new AtomicInteger();
            var result=LibraryPager.read((cursor,limit)->{
                assertEquals(1,limit);probes.incrementAndGet();return new AssetPage(List.of(c),"more",8);
            },()->true,null,base,after->{assertEquals(3,after);feeds.incrementAndGet();return feed;},
                (after,limit)->{assertEquals(3,after);assertEquals(4,limit);requests.incrementAndGet();return updates;},live?feed:null);
            assertEquals(live?0:1,probes.get());assertEquals(live?0:1,feeds.get());assertEquals(1,requests.get());
            assertNotNull(result.patch());assertEquals(Set.of("a","b","d"),result.patch().touched());
            assertEquals(List.of(d),result.patch().added());
            assertEquals(Set.of("b"),result.patch().removed());
            assertEquals(Map.of("a",moved,"d",d),result.patch().live());
            assertEquals(List.of("c","d","a"),ids(result.items()));assertSame(c,result.items().get(0));
            assertEquals(8,result.baselineRevision());assertEquals(6,result.items().get(2).revision());
            assertEquals(List.of("a","b","c"),ids(base.items()));
        }
    }
    @Test public void invalidOrUnsupportedDeltaFallsBackExactlyOnceWithoutApplyingPartialRows()throws Exception{
        List<LibraryDelta.Source> bad=List.of((r,n)->new AssetPage(List.of(a,b,c),null,8),
            (r,n)->new AssetPage(List.of(d,moved),"truncated",8),(r,n)->new AssetPage(List.of(d,moved),null,8),
            (r,n)->new AssetPage(updates.items(),null,9),(r,n)->new AssetPage(List.of(d,d,tombstone),null,8),
            (r,n)->new AssetPage(List.of(d,moved,asset("b","2026",7)),null,8),
            (r,n)->new AssetPage(List.of(d,asset("a","2026",4),tombstone),null,8),
            (r,n)->{throw new SignedHttpClient.HttpStatusException(400,"old");});
        for(var source:bad){
            AtomicInteger full=new AtomicInteger();
            var result=LibraryPager.read((cursor,limit)->{assertEquals(500,limit);full.incrementAndGet();return new AssetPage(List.of(c),null,9);},
                ()->true,null,base,r->feed,source,feed);
            assertEquals(1,full.get());assertNull(result.patch());assertEquals(List.of("c"),ids(result.items()));
        }
        assertThrows(java.io.IOException.class,()->LibraryPager.read((cursor,n)->{throw new AssertionError();},()->true,null,base,
            r->feed,(r,n)->{throw new java.io.IOException("offline");},feed));
        assertThrows(SignedHttpClient.HttpStatusException.class,()->LibraryPager.read((cursor,n)->{throw new AssertionError();},()->true,null,base,
            r->feed,(r,n)->{throw new SignedHttpClient.HttpStatusException(401,"revoked");},feed));
    }
    @Test public void scopeResetOversizedFeedAndBrokenRevisionsNeverUseIncrementalRows()throws Exception{
        List<Change> many=new ArrayList<>();for(int i=0;i<1000;i++)many.add(event("a","updated",4+i));
        for(Changes events:List.of(new Changes(List.of(),9,true),new Changes(many,1004,false),
            new Changes(List.of(event("a","updated",4),event("b","deleted",4)),4,false),
            new Changes(List.of(event("a","updated",5)),4,false),new Changes(List.of(event("a","updated",2)),2,false))){
            var result=LibraryPager.read((c,n)->new AssetPage(List.of(),null,1005),()->true,null,base,r->events,
                (r,n)->{throw new AssertionError("unexpected partial read");},events);
            assertNull(result.patch());assertTrue(result.items().isEmpty());
        }
    }
    @Test public void interruptedTransferAndChangedReconnectHeadCannotPublishAPatch()throws Exception{
        AtomicBoolean current=new AtomicBoolean(true);
        assertThrows(CancellationException.class,()->LibraryPager.read((c,n)->{throw new AssertionError();},current::get,null,base,r->feed,
            (r,n)->{current.set(false);return updates;},feed));
        var result=LibraryPager.read((c,n)->new AssetPage(List.of(a),null,8),()->true,null,base,r->feed,(r,n)->updates,null);
        assertNull(result.patch());assertEquals(List.of("a"),ids(result.items()));
    }
    @Test public void oldUndatedLibraryCanPlaceANewShotFromAVerifiedPrefix()throws Exception{
        List<AssetSummary> rows=new ArrayList<>();
        for(int i=0;i<500;i++)rows.add(LibraryPagerTest.photo(i,1));
        var local=new LibraryPager.Snapshot(rows,500);
        var added=LibraryPagerTest.photo(500,501);
        var change=new Changes(List.of(event(added.assetId(),"created",501)),501,false);
        for(boolean matches:List.of(true,false)){
            AtomicInteger calls=new AtomicInteger();
            var result=LibraryPager.read((cursor,n)->{
                calls.incrementAndGet();
                if(n==500)return new AssetPage(List.of(b),null,501);
                assertTrue(n<=128);
                List<AssetSummary> prefix=new ArrayList<>(rows.subList(0,n-1));
                prefix.add(0,added);if(!matches)prefix.set(1,c);
                return new AssetPage(prefix,"continue",501);
            },()->true,null,local,r->change,(r,n)->new AssetPage(List.of(added),null,501),change);
            assertEquals(matches?1:2,calls.get());
            if(matches){
                assertNotNull(result.patch());assertEquals(501,result.items().size());
                assertEquals(added.assetId(),result.items().get(0).assetId());assertSame(rows.get(499),result.items().get(500));
            }else assertNull(result.patch());
        }
    }
    @Test public void undatedRowsKeepTheirPositionOnDeleteButNeverGuessAnInsertionPoint()throws Exception{
        var unknown=LibraryPagerTest.photo(8,1);
        var local=new LibraryPager.Snapshot(List.of(unknown,b),3);
        Changes deletion=new Changes(List.of(event("b","deleted",7)),7,false);
        var result=LibraryPager.read((c,n)->{throw new AssertionError();},()->true,null,local,r->deletion,
            (r,n)->new AssetPage(List.of(tombstone),null,7),deletion);
        assertSame(unknown,result.items().get(0));assertEquals(1,result.items().size());
        Changes added=new Changes(List.of(event("d","created",5)),5,false);
        var fallback=LibraryPager.read((c,n)->new AssetPage(List.of(unknown,b,d),null,5),()->true,null,local,r->added,
            (r,n)->new AssetPage(List.of(d),null,5),added);
        assertNull(fallback.patch());assertEquals(List.of("asset_8","b","d"),ids(fallback.items()));
    }
}
